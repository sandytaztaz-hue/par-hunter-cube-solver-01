// Par Hunter — a deep two-phase Rubik's Cube solver, written clean-room from first principles.
//
// The cube is Kociemba's cubie model: 8 corners (permutation + orientation 0..2) and 12 edges
// (permutation + orientation 0..1), faces in the order U R F D L B, the 18 half-turn-metric
// moves. The solver is Herbert Kociemba's two-phase algorithm, rebuilt here from the algorithm's
// description alone: phase 1 drives the cube into the G1 subgroup (every edge oriented, every
// corner oriented, the four middle-slice edges in the slice) with an IDA* search over the
// (twist, flip, slice) coordinates, then phase 2 solves inside G1 with a second IDA* over the
// (corner permutation, UD-edge permutation, slice-edge permutation) coordinates. Both phases use
// pruning tables grown by breadth-first search from the solved state at start-up, so the whole
// entry stays one small source file and the search is budgeted by nodes, never by the clock —
// two runs on the same set therefore write byte-identical answers.
//
// The search does not stop at the first solution the way a plain two-phase does: it keeps every
// phase-1 line it can afford, solves phase 2 optimally for each, and keeps the shortest total it
// finds inside a fixed node budget per cube, so the answers land well under the ~21 moves of a
// first-solution two-phase.
//
// Reads /input/<id>/cube.txt for i001..i010 and writes /output/<id>/solution.txt, creating the
// output directories itself. Node 22, standard library only, no network, no clock reads.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// The cube: cubie model. Faces U R F D L B; corners URF UFL ULB UBR DFR DLF DBL DRB;
// edges UR UF UL UB DR DF DL DB FR FL BL BR. A move number is face * 3 + power, power 0 a
// clockwise quarter turn, 1 a half turn, 2 a counter-clockwise quarter turn.
// ---------------------------------------------------------------------------

const FACES = 'URFDLB';

// The six face turns as cubie transforms. For a turn, cp[to] is the corner that moves into
// position `to` (so the corner now at `to` came from cp[to]), and co[to] the twist added there;
// likewise ep / eo for edges. These six tables ARE the definition of the cube's moves.
const BASIC = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // U
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // R
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] }, // F
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // D
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // L
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] }, // B
];

// Facelet indices (0..53, faces U R F D L B, nine each, row by row) of each cubie's facelets.
const CORNER_FACELET = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EDGE_FACELET = [
  [5, 10], [7, 19], [3, 37], [1, 46], [32, 16], [28, 25],
  [30, 43], [34, 52], [23, 12], [21, 41], [50, 39], [48, 14],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

// A cube: cp/co for the 8 corners, ep/eo for the 12 edges. Plain arrays; cloned by slice().
function freshCube() {
  return { cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] };
}

function cloneCube(c) {
  return { cp: c.cp.slice(), co: c.co.slice(), ep: c.ep.slice(), eo: c.eo.slice() };
}

// Apply one basic face turn (face 0..5) to the cube, in place.
function turnFace(c, face) {
  const m = BASIC[face];
  const cp = new Array(8);
  const co = new Array(8);
  for (let to = 0; to < 8; to++) {
    const from = m.cp[to];
    cp[to] = c.cp[from];
    co[to] = (c.co[from] + m.co[to]) % 3;
  }
  const ep = new Array(12);
  const eo = new Array(12);
  for (let to = 0; to < 12; to++) {
    const from = m.ep[to];
    ep[to] = c.ep[from];
    eo[to] = (c.eo[from] + m.eo[to]) % 2;
  }
  c.cp = cp; c.co = co; c.ep = ep; c.eo = eo;
  return c;
}

// Apply move number m (face * 3 + power) to the cube, in place.
function turnMove(c, m) {
  const face = (m / 3) | 0;
  const times = (m % 3) + 1;
  for (let k = 0; k < times; k++) turnFace(c, face);
  return c;
}

function isSolved(c) {
  for (let i = 0; i < 8; i++) if (c.cp[i] !== i || c.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (c.ep[i] !== i || c.eo[i] !== 0) return false;
  return true;
}

const moveName = (m) => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];

// The cube a 54-letter facelet string names, or null when no cube can wear it. The centre of
// each face fixes which colour that face is; a corner is read by finding its U/D facelet (its
// orientation) and matching the other two colours to a corner piece; an edge likewise.
function fromFacelets(s) {
  if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const c = freshCube();
  const seenC = new Set();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const col1 = s[CORNER_FACELET[i][(ori + 1) % 3]];
    const col2 = s[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COLOR.findIndex((cc) => cc[0] === s[CORNER_FACELET[i][ori]] && cc[1] === col1 && cc[2] === col2);
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j);
    c.cp[i] = j;
    c.co[i] = ori;
  }
  const seenE = new Set();
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]];
    const b = s[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
    let o = 0;
    if (j < 0) {
      j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a);
      o = 1;
    }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j);
    c.ep[i] = j;
    c.eo[i] = o;
  }
  return c;
}

// The facelet string of a cube (used only to double-check a solution before writing it out).
function toFacelets(c) {
  const out = new Array(54);
  for (let i = 0; i < 6; i++) out[9 * i + 4] = FACES[i];
  for (let i = 0; i < 8; i++) for (let n = 0; n < 3; n++) out[CORNER_FACELET[i][(n + c.co[i]) % 3]] = CORNER_COLOR[c.cp[i]][n];
  for (let i = 0; i < 12; i++) for (let n = 0; n < 2; n++) out[EDGE_FACELET[i][(n + c.eo[i]) % 2]] = EDGE_COLOR[c.ep[i]][n];
  return out.join('');
}

// ---------------------------------------------------------------------------
// Coordinates. Each coordinate is a single number that captures one aspect of the cube,
// so the search walks numbers through precomputed move tables instead of whole cubies.
//   twist  0..2186  corner orientations as a base-3 number (7 free corners; the 8th is
//                   forced, the orientations always summing to 0 mod 3)
//   flip   0..2047  edge orientations as a base-2 number (11 free edges; the 12th is
//                   forced, the orientations always summing to 0 mod 2)
//   slice  0..494   which 4 of the 12 edge slots hold the middle-slice edges (FR FL BL BR),
//                   as a combination index
//   cp     0..40319 corner permutation in the factorial number system
//   udep   0..40319 permutation of the 8 U/D edges among their 8 slots (phase 2 only)
//   slep   0..23    permutation of the 4 slice edges among their 4 slots (phase 2 only)
// A coordinate's transition under a move depends only on the coordinate and the move, never
// on the rest of the cube — that is what makes the move tables below possible.
// ---------------------------------------------------------------------------

const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
function binom(n, k) {
  if (n < k || k < 0) return 0;
  let r = 1;
  for (let i = 0; i < k; i++) r = (r * (n - i)) / (i + 1);
  return r;
}

// --- twist ---
function encodeTwist(c) {
  let t = 0;
  for (let i = 6; i >= 0; i--) t = t * 3 + c.co[i];
  return t;
}
function decodeTwist(t, co) {
  let sum = 0;
  for (let i = 0; i < 7; i++) {
    co[i] = t % 3;
    t = (t / 3) | 0;
    sum += co[i];
  }
  co[7] = (3 - (sum % 3)) % 3;
}

// --- flip ---
function encodeFlip(c) {
  let f = 0;
  for (let i = 10; i >= 0; i--) f = f * 2 + c.eo[i];
  return f;
}
function decodeFlip(f, eo) {
  let sum = 0;
  for (let i = 0; i < 11; i++) {
    eo[i] = f & 1;
    f >>= 1;
    sum += eo[i];
  }
  eo[11] = sum % 2;
}

// --- slice (positions of the slice edges, pieces 8..11) ---
function encodeSlice(c) {
  const pos = [];
  for (let i = 0; i < 12; i++) if (c.ep[i] >= 8) pos.push(i);
  let s = 0;
  for (let k = 0; k < 4; k++) s += binom(pos[k], k + 1);
  return s;
}
function decodeSlice(s, slots) {
  // Recover the 4 sorted positions a<b<c<d with C(a,1)+C(b,2)+C(c,3)+C(d,4) == s, largest first.
  let rest = s;
  let hi = 11;
  for (let k = 4; k >= 1; k--) {
    let v = hi;
    while (binom(v, k) > rest) v--;
    slots[k - 1] = v;
    rest -= binom(v, k);
    hi = v - 1;
  }
}

// --- corner permutation (factorial number system) ---
function encodePerm(p, n) {
  let code = 0;
  for (let i = 0; i < n; i++) {
    let less = 0;
    for (let j = i + 1; j < n; j++) if (p[j] < p[i]) less++;
    code += less * FACT[n - 1 - i];
  }
  return code;
}
function decodePerm(code, n, p) {
  const pool = [];
  for (let i = 0; i < n; i++) pool.push(i);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const idx = (code / f) | 0;
    code -= idx * f;
    p[i] = pool.splice(idx, 1)[0];
  }
}

function encodeCP(c) { return encodePerm(c.cp, 8); }
function encodeUDEp(c) {
  // The 8 U/D edges (pieces 0..7) as they sit in the 8 U/D slots (positions 0..7).
  return encodePerm(c.ep.slice(0, 8), 8);
}
function encodeSliceEp(c) {
  // The 4 slice edges (pieces 8..11) as they sit in the 4 slice slots (positions 8..11).
  return encodePerm([c.ep[8] - 8, c.ep[9] - 8, c.ep[10] - 8, c.ep[11] - 8], 4);
}

// Build a cubie that carries one coordinate and is solved everywhere else, so a move table
// can be grown by applying a move and re-reading the coordinate.
function cubeWithTwist(t) {
  const c = freshCube();
  decodeTwist(t, c.co);
  return c;
}
function cubeWithFlip(f) {
  const c = freshCube();
  decodeFlip(f, c.eo);
  return c;
}
function cubeWithSlice(s) {
  const c = freshCube();
  const slots = [0, 0, 0, 0];
  decodeSlice(s, slots);
  const inSlice = new Set(slots);
  let ud = 0;
  let sl = 8;
  for (let i = 0; i < 12; i++) c.ep[i] = inSlice.has(i) ? sl++ : ud++;
  return c;
}
function cubeWithCP(cpCode) {
  const c = freshCube();
  decodePerm(cpCode, 8, c.cp);
  return c;
}
function cubeWithUDEp(code) {
  const c = freshCube();
  // The UD permutation lives in ep[0..7]; ep[8..11] stay solved.
  const p = new Array(8);
  decodePerm(code, 8, p);
  for (let i = 0; i < 8; i++) c.ep[i] = p[i];
  return c;
}
function cubeWithSliceEp(code) {
  const c = freshCube();
  const p = new Array(4);
  decodePerm(code, 4, p);
  for (let i = 0; i < 4; i++) c.ep[8 + i] = p[i] + 8;
  return c;
}

// ---------------------------------------------------------------------------
// Move tables: for every value of a coordinate and every move, the coordinate after the
// move. Grown once at start-up by decoding the coordinate into a cubie, turning it, and
// re-encoding — no hand-derived transition rules anywhere.
// ---------------------------------------------------------------------------

// Phase 2's move set: U U2 U' D D2 D' R2 L2 F2 B2 (only these keep a G1 cube inside G1).
const P2_MOVES = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];
const P2_FACE = [0, 0, 0, 3, 3, 3, 1, 4, 2, 5];

const NTWIST = 2187;
const NFLIP = 2048;
const NSLICE = 495;
const NCP = 40320;
const NSLEP = 24;

let twistMove, flipMove, sliceMove, cpMove, udepMove, slepMove;

function buildMoveTables() {
  twistMove = new Uint16Array(NTWIST * 18);
  for (let t = 0; t < NTWIST; t++) {
    for (let m = 0; m < 18; m++) {
      const c = cubeWithTwist(t);
      turnMove(c, m);
      twistMove[t * 18 + m] = encodeTwist(c);
    }
  }
  flipMove = new Uint16Array(NFLIP * 18);
  for (let f = 0; f < NFLIP; f++) {
    for (let m = 0; m < 18; m++) {
      const c = cubeWithFlip(f);
      turnMove(c, m);
      flipMove[f * 18 + m] = encodeFlip(c);
    }
  }
  sliceMove = new Uint16Array(NSLICE * 18);
  for (let s = 0; s < NSLICE; s++) {
    for (let m = 0; m < 18; m++) {
      const c = cubeWithSlice(s);
      turnMove(c, m);
      sliceMove[s * 18 + m] = encodeSlice(c);
    }
  }
  cpMove = new Uint16Array(NCP * 10);
  for (let p = 0; p < NCP; p++) {
    for (let mi = 0; mi < 10; mi++) {
      const c = cubeWithCP(p);
      turnMove(c, P2_MOVES[mi]);
      cpMove[p * 10 + mi] = encodeCP(c);
    }
  }
  udepMove = new Uint16Array(NCP * 10);
  for (let p = 0; p < NCP; p++) {
    for (let mi = 0; mi < 10; mi++) {
      const c = cubeWithUDEp(p);
      turnMove(c, P2_MOVES[mi]);
      udepMove[p * 10 + mi] = encodeUDEp(c);
    }
  }
  slepMove = new Uint8Array(NSLEP * 10);
  for (let p = 0; p < NSLEP; p++) {
    for (let mi = 0; mi < 10; mi++) {
      const c = cubeWithSliceEp(p);
      turnMove(c, P2_MOVES[mi]);
      slepMove[p * 10 + mi] = encodeSliceEp(c);
    }
  }
}

// ---------------------------------------------------------------------------
// Pruning tables: breadth-first distances from the solved pair. A pair's table entry is a
// lower bound on the moves still needed, and the maximum of two such bounds is what the
// search trusts. Grown once at start-up; the tables are the reason phase 1 can be searched
// to depth 12 and phase 2 solved optimally without the tree exploding.
//   sliceTwist  [slice][twist]  495 x 2187, 18 moves
//   sliceFlip   [slice][flip]   495 x 2048, 18 moves
//   cpSlep      [cp][slep]      40320 x 24, 10 phase-2 moves
//   udepSlep    [udep][slep]    40320 x 24, 10 phase-2 moves
// ---------------------------------------------------------------------------

let sliceTwist, sliceFlip, cpSlep, udepSlep;

// Breadth-first search over pairs (a, b), starting from the pair `start`. moveA/moveB are
// flat [coord * nMoves + m] tables. The start is the SOLVED pair: for the phase-1 tables
// that is (slice = 494, twist/flip = 0), because the solved cube wears its slice edges in
// slots 8..11, whose combination index is 494 — not 0.
function bfsPairs(sizeA, sizeB, moveA, moveB, nMoves, start) {
  const total = sizeA * sizeB;
  const dist = new Int8Array(total);
  dist.fill(-1);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;
  dist[start] = 0;
  queue[tail++] = start;
  while (head < tail) {
    const cur = queue[head++];
    const a = (cur / sizeB) | 0;
    const b = cur - a * sizeB;
    const d = dist[cur];
    const baseA = a * nMoves;
    const baseB = b * nMoves;
    for (let m = 0; m < nMoves; m++) {
      const na = moveA[baseA + m];
      const nb = moveB[baseB + m];
      const nxt = na * sizeB + nb;
      if (dist[nxt] === -1) {
        dist[nxt] = d + 1;
        queue[tail++] = nxt;
      }
    }
  }
  return dist;
}

function buildPruningTables() {
  // The solved slice coordinate: the four slice edges sit in slots 8, 9, 10, 11.
  const SLICE_SOLVED = 494;
  sliceTwist = bfsPairs(NSLICE, NTWIST, sliceMove, twistMove, 18, SLICE_SOLVED * NTWIST + 0);
  sliceFlip = bfsPairs(NSLICE, NFLIP, sliceMove, flipMove, 18, SLICE_SOLVED * NFLIP + 0);
  cpSlep = bfsPairs(NCP, NSLEP, cpMove, slepMove, 10, 0);
  udepSlep = bfsPairs(NCP, NSLEP, udepMove, slepMove, 10, 0);
}

// ---------------------------------------------------------------------------
// The search. Two IDA* searches, both budgeted by nodes, never by the clock.
//
// Phase 1 walks (twist, flip, slice) through the 18 moves, never repeating a face twice
// running (two turns of one face are one turn, or cancel — no shortest solution does it),
// and trusts max(sliceTwist, sliceFlip) as its remaining distance. It enumerates phase-1
// lines of increasing length; every line that lands in G1 is handed to phase 2.
//
// Phase 2 walks (cp, udep, slep) through the 10 G1 moves, trusting max(cpSlep, udepSlep),
// and returns the shortest completion it can find under the length cap — the first one
// iterative deepening finds is optimal for that G1 cube.
//
// The outer loop keeps the best total found and tightens both searches around it, so the
// solver spends its nodes chasing shorter answers instead of re-proving long ones.
// ---------------------------------------------------------------------------

let nodes = 0;
let nodeLimit = 0;
let aborted = false;
let best = 23; // start a hair above the plain two-phase's ~22, so the first answers land at
// once and the hunt then tightens around them instead of wandering to depth 30
let bestMoves = null;
let startCube = null;
const path1 = new Array(13);
const path2 = new Array(19);
let sol2Len = 0;
// A single phase-2 hunt is capped on its own: one awkward G1 cube must never eat the whole
// budget while cheaper lines wait. When the cap trips, that line is skipped, not the cube.
const P2_CAP = 100000;
let p2Start = 0;
let p2aborted = false;

function dfs2(cp, udep, slep, depth, maxDepth, prevFace) {
  if (++nodes > nodeLimit) { aborted = true; return false; }
  if (nodes - p2Start > P2_CAP) { p2aborted = true; return false; }
  const lb = Math.max(cpSlep[cp * NSLEP + slep], udepSlep[udep * NSLEP + slep]);
  if (depth + lb > maxDepth) return false;
  if (lb === 0) { sol2Len = depth; return true; }
  if (depth === maxDepth) return false;
  for (let mi = 0; mi < 10; mi++) {
    const face = P2_FACE[mi];
    if (face === prevFace) continue;
    path2[depth] = P2_MOVES[mi];
    if (dfs2(cpMove[cp * 10 + mi], udepMove[udep * 10 + mi], slepMove[slep * 10 + mi], depth + 1, maxDepth, face)) return true;
    if (aborted || p2aborted) return false;
  }
  return false;
}

// Shortest phase-2 completion of this G1 cube, at most maxDepth moves, or null.
function searchPhase2(cp, udep, slep, maxDepth) {
  const lb = Math.max(cpSlep[cp * NSLEP + slep], udepSlep[udep * NSLEP + slep]);
  p2Start = nodes;
  p2aborted = false;
  for (let d = lb; d <= maxDepth; d++) {
    sol2Len = 0;
    if (dfs2(cp, udep, slep, 0, d, -1)) return path2.slice(0, sol2Len);
    if (aborted || p2aborted) return null;
  }
  return null;
}

// A phase-1 line of length d1 has landed in G1: solve its phase 2 and keep the total if
// it beats the best so far.
function tryPhase2(d1) {
  if (aborted) return;
  const g = cloneCube(startCube);
  for (let i = 0; i < d1; i++) turnMove(g, path1[i]);
  const cp = encodeCP(g);
  const udep = encodeUDEp(g);
  const slep = encodeSliceEp(g);
  const lb2 = Math.max(cpSlep[cp * NSLEP + slep], udepSlep[udep * NSLEP + slep]);
  if (d1 + lb2 >= best) return;
  const maxD2 = best - d1 - 1;
  const sol2 = searchPhase2(cp, udep, slep, maxD2);
  if (sol2 !== null) {
    const total = d1 + sol2.length;
    if (total < best) {
      best = total;
      bestMoves = path1.slice(0, d1).concat(sol2);
    }
  }
}

function dfs1(twist, flip, slice, depth, maxDepth, prevFace) {
  if (++nodes > nodeLimit) { aborted = true; return; }
  const lb = Math.max(sliceTwist[slice * NTWIST + twist], sliceFlip[slice * NFLIP + flip]);
  if (depth + lb > maxDepth) return;
  if (depth === maxDepth) {
    if (lb === 0) tryPhase2(depth);
    return;
  }
  // Reaching G1 early (lb === 0, depth < maxDepth) is not a stop: the line of this length
  // was already tried when the outer loop ran at that depth, but a longer line through
  // here can reach a different G1 state with a shorter phase 2, so keep walking.
  for (let m = 0; m < 18; m++) {
    const face = (m / 3) | 0;
    if (face === prevFace) continue;
    path1[depth] = m;
    dfs1(twistMove[twist * 18 + m], flipMove[flip * 18 + m], sliceMove[slice * 18 + m], depth + 1, maxDepth, face);
    if (aborted) return;
  }
}

// Solve one cube inside a fixed node budget. Returns the move list (null only when no
// answer under the opening cap exists: the caller then retries with a loose cap, so a cube
// is never left unanswered).
function solveCube(cube, budget, initBest) {
  nodes = 0;
  nodeLimit = budget;
  aborted = false;
  best = initBest;
  bestMoves = null;
  startCube = cube;
  const twist = encodeTwist(cube);
  const flip = encodeFlip(cube);
  const slice = encodeSlice(cube);
  const lb1 = Math.max(sliceTwist[slice * NTWIST + twist], sliceFlip[slice * NFLIP + flip]);
  for (let d1 = lb1; d1 <= 12; d1++) {
    if (d1 >= best) break;
    dfs1(twist, flip, slice, 0, d1, -1);
    if (aborted) break;
    // An 18-move answer is already excellent (par is 14-16); stop hunting here and let
    // the unspent nodes roll forward to the cubes still sitting at 21-22.
    if (best <= 18) break;
  }
  return bestMoves;
}

// ---------------------------------------------------------------------------
// Driver. One wall is shared by ten cubes, so the node budget is shared too: each cube is
// offered an equal slice of what is left, and whatever it does not spend rolls forward to
// the cubes after it. The split is by node count alone, so the answers never depend on
// timing, the machine, or the environment.
// ---------------------------------------------------------------------------

const MAXD1 = 12;
const TOTAL_NODES = 200000000;

function main() {
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  buildMoveTables();
  buildPruningTables();
  const ids = readdirSync(I).sort();
  let pool = TOTAL_NODES;
  for (let k = 0; k < ids.length; k++) {
    const id = ids[k];
    const facelets = readFileSync(join(I, id, 'cube.txt'), 'utf8').trim();
    const cube = fromFacelets(facelets);
    if (cube === null) throw new Error(`${id}/cube.txt names no cube`);
    const share = Math.floor(pool / (ids.length - k));
    let moves = solveCube(cube, share, 23);
    pool -= nodes;
    if (moves === null) {
      // No answer under the opening cap (a cube whose shortest two-phase line is longer):
      // finish it with a loose cap, so no instance is ever left unanswered.
      moves = solveCube(cube, Number.MAX_SAFE_INTEGER, 31);
      pool = 0;
    }
    // Double-check the answer really solves this cube before writing it out.
    const check = cloneCube(cube);
    for (const m of moves) turnMove(check, m);
    if (!isSolved(check)) throw new Error(`${id}: solution does not solve the cube`);
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'solution.txt'), moves.map(moveName).join(' ') + '\n');
  }
}

main();
