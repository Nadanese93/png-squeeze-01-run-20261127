# png-squeeze-01-run-20261127

[![bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Nadanese93/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Nadanese93/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Lossless PNG compressor for the Make.fun `png-squeeze-01-run-20261127` bounty.
Node stdlib only — no dependencies, no network, deterministic output.

## How it works

`main.ts` reads each `/input/<id>/image.png` (1280×720 RGBA 8-bit stored PNG),
decodes it with `node:zlib`, and re-encodes it as small as possible, losslessly:

1. **Colour-type reduction per instance** — count distinct RGBA colours.
   ≤ 256 colours → palette (type 3) with a `tRNS` chunk when any alpha < 255.
   All grey (`R = G = B`) → type 0 (opaque) or type 4 (with alpha).
   All opaque, not grey → type 2 (RGB). Otherwise type 6 (RGBA).
   Fully transparent pixels keep their exact colour (lossless, including alpha 0).
2. **Per-row filter choice** — for every row, pick the filter (0–4) with the
   smallest sum of |signed byte| (min-sum heuristic, ties → lower filter type).
   Fixed-Paeth, fixed-Sub and fixed-Up variants are built as extra candidates
   (Sub wins outright on smooth horizontal runs).
3. **Compression** — each candidate is deflated with zlib level 9 (default and
   filtered strategies tried); the smallest deflate stream wins.
4. **PNG writer** — signature, IHDR, PLTE/tRNS only when needed, a single IDAT
   zlib stream, IEND, with a hand-rolled CRC-32 table.

## Run

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Reads `MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR` (defaults `/input` / `/output`),
creates `/output/<id>/` itself, and answers all 8 instances in one run, well
inside the 60 s wall budget. Two runs produce byte-identical output.

## Practice results

See the build report for per-instance sizes vs the house baseline
(fixed-paeth 1.0.0) and the practice scores computed from the manifest
floor/target values.

## License

MIT — see [LICENSE](LICENSE).
