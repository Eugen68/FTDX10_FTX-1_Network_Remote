# HamNoise models (copy)

Unchanged copies of the WebAssembly models of [HamNoise](https://github.com/e04/HamNoise) by e04,
MIT License, Copyright (c) 2026 e04 (full text in [`NOTICE`](../../NOTICE), section 6).

| File | From HamNoise commit | SHA-256 |
|---|---|---|
| `67ba309/denoise-cw.wasm` | 67ba309e4fef7e1438bce1a6de246d5907bed4c8 `web/public/denoise-cw.wasm` | 7e39fbba322dc9aa88135cf4eb1b27dc2f278997e1ef7a734d2159ae9435535b |
| `67ba309/denoise-voice.wasm` | 67ba309e4fef7e1438bce1a6de246d5907bed4c8 `web/public/denoise-voice.wasm` | d032f7cf2c36df685a253772eb4ea50c6a19d0e9b54e27c409a72aa0d9dacd97 |
| `dba16b8/denoise.wasm` | dba16b86ce9b573f52a4d328d47d02db6d6c038a `web/public/denoise.wasm` | e21a6c46918caa725961107a27dd872ac043348b216fc60b136ad580243589c8 |

The page (`main/web/js/hamnoise.js`) downloads these from HamNoise's repository and uses this copy only when that
fails or the checksum does not match. They are not built into the firmware. Do not change or rename them: the page
checks the SHA-256 above and the path.
