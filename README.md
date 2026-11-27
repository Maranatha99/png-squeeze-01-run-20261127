# png-squeeze-01-run-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Maranatha99/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Maranatha99/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Squeeze screenshots into the smallest PNG, losslessly. A single Node 22 program (`main.ts`, pure stdlib) that reads 8 stored PNG screenshots (1280×720 RGBA) and rewrites each one as small as it can: its own PNG decoder, colour-type reduction (palette ≤256 colours, grey, RGB, RGBA — transparent pixels kept exactly), adaptive per-row filter choice, zlib level 9, plus a self-written optimal-parse DEFLATE (lazy matching, hash chains, dynamic Huffman per block) kept as a candidate alongside zlib and picked per image by smallest output. Deterministic: two runs produce byte-identical output.

Practice-set score (grade-local): **705,138** vs house baseline fixed-paeth **420,399** — 8/8 instances answered, ~16 s for the set (limit 60 s).

## Run it

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=/tmp/out node main.ts
```

Reads `/input/<id>/image.png` (or `$MAKEFUN_INPUT_DIR/<id>/image.png` locally) and writes `/output/<id>/image.png`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=s11m3687&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
