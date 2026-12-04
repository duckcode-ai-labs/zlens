/*
 * ZLens compatibility header for building Microsoft's XPress9 decoder
 * (microsoft/, unmodified) for WebAssembly (wasm32, no C library).
 * Copyright 2026 DuckCode AI Labs. Licensed under the Apache License 2.0.
 *
 * Force-included before every Microsoft file (clang -include). It maps the
 * few Microsoft C compiler words the decoder uses to plain clang, so that
 * Microsoft's files are compiled byte for byte as published.
 */
#ifndef ZLENS_XPRESS9_COMPAT_H
#define ZLENS_XPRESS9_COMPAT_H

/* 64-bit integer keyword and the unaligned pointer qualifier. */
#define __int64 long long
#define __unaligned

/* Plain C calling convention: wasm32 has only one. */
#define XPRESS9_CALL

/* No SSE on WebAssembly; shifts are cheap, so use them for powers of two
 * (the same choice the decoder makes on 32-bit x86). */
#define XPRESS9_USE_SSE2 0
#define XPRESS9_USE_SSE4 0
#define XPRESS9_HAVE_BARREL_SHIFTER 1
#define XPRESS9_DEBUG_PERF_STAT 0

/* Errors record status, line and function only: no printf, no C library. */
#define XPRESS9_MAX_TRACE_LEVEL 1

/* __declspec(align(n)) -> __attribute__((aligned(n))) */
#define __declspec(x) ZLENS_DECLSPEC_##x
#define ZLENS_DECLSPEC_align(n) __attribute__((aligned(n)))

/* Index of the highest set bit, as the Microsoft intrinsic. */
static inline unsigned char _BitScanReverse(unsigned long *index, unsigned long mask) {
  if (mask == 0) return 0;
  *index = 31u - (unsigned long)__builtin_clz((unsigned)mask);
  return 1;
}

#endif /* ZLENS_XPRESS9_COMPAT_H */
