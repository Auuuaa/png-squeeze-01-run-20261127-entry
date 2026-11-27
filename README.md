# png-squeeze-01-run-20261127-entry

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Auuuaa/png-squeeze-01-run-20261127-entry/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Auuuaa/png-squeeze-01-run-20261127-entry/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

PNG Squeeze — a single self-contained `main.ts` (Node 22 stdlib only) that re-encodes the kit's 1280×720 screenshots into the smallest valid lossless PNGs. It screens every lossless form the rules allow (palette, grey, grey+alpha, RGB, RGBA, tRNS key) and every filter choice with zlib, then re-encodes the winner with a custom optimal-parse deflate (hash-chain longest-match search, dynamic-programming parse, length-limited Huffman, 200 KB blocks), keeping whichever of it or zlib level 9 is smaller. Deterministic, no network, no clock reads.

Practice-set score with the kit's own scorer: **739,154** (all 8 instances answered), vs the house baseline of 420,399 — comfortably above the reward bar.

## Run it

```sh
node main.ts
```

Reads screenshots from `$MAKEFUN_INPUT_DIR` (default `/input`), writes squeezed PNGs to `$MAKEFUN_OUTPUT_DIR` (default `/output`).

---

<sub>Entered on [make.fun](https://make.fun/?ref=j8zsssgk&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
