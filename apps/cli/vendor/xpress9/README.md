# XPress9 decoder (vendored)

ZLens reads the model inside a Power BI `.pbix` (its `DataModel` entry), which Power BI Desktop
compresses with XPress9. This folder holds Microsoft's XPress9 decoder, unmodified, and what ZLens
builds around it. The build is WebAssembly with no imports, embedded in
`apps/cli/src/bi-import/xpress9-wasm.ts`: no native code, no other program and no Python at run time.
It is used only by the whole-report Power BI import (the `powerBiWholeReport` switch, ZLens app for
Snowflake only for now).

## Microsoft's files (`microsoft/`)

From [microsoft/Extensible-Storage-Engine](https://github.com/microsoft/Extensible-Storage-Engine),
folder `dev/ese/src/_xpress9`, at repository commit `7030fe7407615160e54d152e4ef704eede2fdd7e` (the folder
last changed at `4db40470c4bb5a4a825acda2e65fc2f863bb3167`). MIT License, Copyright (c) Microsoft
Corporation: the licence text is `microsoft/LICENSE` (the repository's `LICENSE`). Only the decoder's
files are here, byte for byte as published:

| File | SHA-256 |
|---|---|
| `LICENSE` | `c2cfccb812fe482101a8f04597dfc5a9991a6b2748266c47ac91b6a5aae15383` |
| `Xpress9DecHuffman.c` | `515f215bd2c36f98e49dc1cb03472b8d7f1b5cfffc1e3c297f4fd4bd92c414b5` |
| `Xpress9DecLz77.c` | `cd3f5706addb68dbbbece5ee06d6cdbe075f84a47596dbb4af60a6cf515942a1` |
| `Xpress9Internal.h` | `33601759c8621e9e71bd89c1a46d28c0556e8f1f35d0e88558a3d78c6cfcdbdd` |
| `Xpress9Lz77Dec.i` | `6639ddd7e23438dd46067ca211eb508e7fb1c479d4ad6f0f51f89f731c457e23` |
| `Xpress9Misc.c` | `d16cd53dd8ff0429d08daebf3070583938734b3ee176fa42c947b13966a2ff3f` |
| `xpress9.h` | `95cafc485e848bedfa395776b7aec2af96c038e24e22da3344e7ceb26ff8df36` |

## ZLens's files (Apache-2.0)

- `zlens-compat.h`: force-included before every Microsoft file; maps the few Microsoft C compiler
  words the decoder uses (`__int64`, `__declspec(align)`, `_BitScanReverse`, …) to plain clang, and
  turns off SSE and tracing, so Microsoft's files compile unchanged.
- `shim/`: the three headers the decoder includes (`stdlib.h`, `string.h`, and `Xpress9.h` for the
  include's spelling), for a build with no C library.
- `zlens-xpress9.c`: the wrapper JavaScript calls. A bump allocator, `memset`/`memcpy`/`memmove`, and
  `zx_init`, `zx_start`, `zx_input`, `zx_output`, `zx_decode`, `zx_status`, `zx_line`: one decoder per
  WebAssembly instance, one chunk at a time, a new stream (history window) on `zx_start`.
- `build.mjs`: compiles all of it and writes `src/bi-import/xpress9-wasm.ts` (the module as hex,
  its SHA-256, and Microsoft's licence in the header). ZLens checks the SHA-256 before it compiles the
  module.

## Building

Needs clang with the `wasm32` target and `wasm-ld` (LLVM 20 or later; Apple's clang has no wasm32
target, Homebrew's `llvm` and `lld` do):

```
ZLENS_CLANG=/opt/homebrew/opt/llvm/bin/clang ZLENS_WASM_LD=/opt/homebrew/opt/lld/bin/wasm-ld node apps/cli/vendor/xpress9/build.mjs
```

`--check` rebuilds and compares the SHA-256 with the committed module instead of writing it. The
committed module was built with Homebrew clang 23.1.6: 33,754 bytes, SHA-256
`a344aee59a31bf43e5cbcf7156eca1a992dd8792b99285ff0037b1f2bf0e9eec`. File names are passed to clang
relative to this folder and debug information is off, so the module holds no path from the machine that
built it; another clang version may give different bytes that decode the same.

## Format references

The `.pbix` framing (the 102-byte signature, `[size][compressed size]` chunks, the multithreaded
header) and the model backup's layout were learnt by reading
[Hugoberry/pbixray](https://github.com/Hugoberry/pbixray) (MIT, commit `c5da940b`) and
[Hugoberry/xpress9-python](https://github.com/Hugoberry/xpress9-python) (MIT, commit `ff81bd9f`). No
code was copied from them.
