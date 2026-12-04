/* Native build of Microsoft's XPress9 encoder for fixture generation only (test fixtures only; not part of ZLens). */
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#define __int64 long long
#define __unaligned
#define XPRESS9_CALL
#define XPRESS9_USE_SSE2 0
#define XPRESS9_USE_SSE4 0
#define XPRESS9_HAVE_BARREL_SHIFTER 1
#define XPRESS9_DEBUG_PERF_STAT 0
#define XPRESS9_MAX_TRACE_LEVEL 1
#define __declspec(x) ZL_DECLSPEC_##x
#define ZL_DECLSPEC_align(n) __attribute__((aligned(n)))
static inline unsigned char _BitScanReverse(unsigned long *index, unsigned long mask) { if (!mask) return 0; *index = 31u - (unsigned long)__builtin_clz((unsigned)mask); return 1; }
static inline unsigned char _BitScanForward(unsigned long *index, unsigned long mask) { if (!mask) return 0; *index = (unsigned long)__builtin_ctz((unsigned)mask); return 1; }
static inline unsigned long long __rdtsc(void) { return 0; }
