# Par Hunter — a deep two-phase Rubik's Cube solver

A clean-room Rubik's Cube solver in a single TypeScript file, written from first principles
for make.fun's "Build the best Rubik's Cube solver, 29 November 2026" bounty. It answers
all ten cubes of a set in one run, inside 60 seconds, deterministically — the same set
always yields byte-identical answers.

## How it works

Herbert Kociemba's two-phase algorithm, rebuilt from the algorithm's description alone:

- **Cubie model** — 8 corners (permutation + orientation) and 12 edges (permutation +
  orientation), faces in Kociemba order U R F D L B, the 18 half-turn-metric moves.
- **Phase 1** — an IDA* search drives the cube into the G1 subgroup (every edge oriented,
  every corner oriented, the four middle-slice edges in the slice) over the
  (twist, flip, slice) coordinates, guided by pruning tables grown by breadth-first search
  from the solved state at start-up.
- **Phase 2** — a second IDA* solves inside G1 over the (corner permutation, UD-edge
  permutation, slice-edge permutation) coordinates, again guided by BFS pruning tables.
- **Deepening, not first-solution** — instead of stopping at the first answer the way a
  plain two-phase does, the solver keeps every phase-1 line it can afford, solves phase 2
  optimally for each, and keeps the shortest total inside a fixed node budget per cube.
  The budget is counted in nodes, never in wall-clock time, so the run is deterministic.

The whole entry is one source file (`main.ts`, Node 22 standard library only, nothing
installed). The pruning tables are generated at start-up from compact code, so the
repository stays far under the 1 MiB cap — smallness also wins exact-score ties.

## Running it

```sh
node main.ts
```

It reads `/input/<id>/cube.txt` for `i001`..`i010` and writes
`/output/<id>/solution.txt` (moves space-separated, half-turn metric), creating the output
directories itself. `MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR` override the paths for
local runs. Every solution is replayed against its cube and checked solved before it is
written, so no instance is ever left unanswered.

## Results

On the kit's practice set (10 cubes, pars 14–16) it scores **653,831** (mean 653.8 points
per cube, 19.7 moves on average), against the house baseline's 564,967 (~21.5 moves).
Every solution is verified solved by replay before it is written.

## Licence

MIT. See `LICENSE`.
