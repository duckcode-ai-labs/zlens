/*
 * ZLens wrapper around Microsoft's XPress9 decoder, built for WebAssembly.
 * Copyright 2026 DuckCode AI Labs. Licensed under the Apache License 2.0.
 *
 * One decoder per WebAssembly instance. JavaScript asks for an input and an
 * output buffer, copies one compressed chunk in, and calls zx_decode. A new
 * XPress9 stream (a new history window) starts with zx_start.
 */
#include <stddef.h>
#include "microsoft/xpress9.h"

/* The decoder calls these. With bulk memory (on by default for wasm32 in
 * clang 20 and later, and required by the build script) the builtins become
 * the memory.fill and memory.copy instructions, never a call back here. */
void *memset(void *dst, int value, size_t size) { return __builtin_memset(dst, value, size); }
void *memcpy(void *dst, const void *src, size_t size) { return __builtin_memmove(dst, src, size); }
void *memmove(void *dst, const void *src, size_t size) { return __builtin_memmove(dst, src, size); }

/* Bump allocator over linear memory. The decoder is created once and never
 * freed while the instance lives; the input and output buffers are reused
 * and only grow. */
extern unsigned char __heap_base;
static size_t heap_top = 0;

static void *bump_alloc(size_t size) {
  if (heap_top == 0) heap_top = (size_t)&__heap_base;
  size_t start = (heap_top + 255u) & ~(size_t)255u;
  size_t end = start + size;
  size_t have = __builtin_wasm_memory_size(0) * 65536u;
  if (end > have) {
    size_t pages = (end - have + 65535u) / 65536u;
    if (__builtin_wasm_memory_grow(0, pages) == (size_t)-1) return NULL;
  }
  heap_top = end;
  return (void *)start;
}

static void *XpressAlloc(void *context, int size) {
  (void)context;
  if (size <= 0) return NULL;
  return bump_alloc((size_t)size);
}

static XPRESS9_DECODER decoder = NULL;
static XPRESS9_STATUS status;
static unsigned char *in_buf = NULL;
static size_t in_cap = 0;
static unsigned char *out_buf = NULL;
static size_t out_cap = 0;

/* Last error: Xpress9Status_* code and the Microsoft source line. */
__attribute__((export_name("zx_status"))) unsigned zx_status(void) { return status.m_uStatus; }
__attribute__((export_name("zx_line"))) unsigned zx_line(void) { return status.m_uLineNumber; }

/* Create the decoder (window up to 4 MiB) and start a stream. 0 = ok. */
__attribute__((export_name("zx_init"))) unsigned zx_init(void) {
  memset(&status, 0, sizeof(status));
  if (decoder == NULL) {
    decoder = Xpress9DecoderCreate(&status, NULL, XpressAlloc, XPRESS9_WINDOW_SIZE_LOG2_MAX, 0);
    if (decoder == NULL || status.m_uStatus != Xpress9Status_OK) {
      decoder = NULL;
      return status.m_uStatus ? status.m_uStatus : Xpress9Status_NotEnoughMemory;
    }
  }
  Xpress9DecoderStartSession(&status, decoder, 1);
  return status.m_uStatus;
}

/* Start a new XPress9 stream: forget the history window. 0 = ok. */
__attribute__((export_name("zx_start"))) unsigned zx_start(void) {
  if (decoder == NULL) return zx_init();
  memset(&status, 0, sizeof(status));
  Xpress9DecoderStartSession(&status, decoder, 1);
  return status.m_uStatus;
}

/* Buffers of at least `size` bytes; 0 when memory cannot grow. */
__attribute__((export_name("zx_input"))) unsigned char *zx_input(unsigned size) {
  if (size > in_cap) {
    in_buf = (unsigned char *)bump_alloc(size);
    in_cap = in_buf ? size : 0;
  }
  return in_buf;
}

__attribute__((export_name("zx_output"))) unsigned char *zx_output(unsigned size) {
  if (size > out_cap) {
    out_buf = (unsigned char *)bump_alloc(size);
    out_cap = out_buf ? size : 0;
  }
  return out_buf;
}

/*
 * Decode one compressed chunk of `in_size` bytes from the input buffer into
 * the output buffer (at most `out_size` bytes). Returns the number of bytes
 * written, or -1 on error (see zx_status / zx_line). Returns -2 when the
 * chunk holds more data than `out_size`.
 */
__attribute__((export_name("zx_decode"))) int zx_decode(unsigned in_size, unsigned out_size) {
  if (decoder == NULL || in_buf == NULL || out_buf == NULL || in_size > in_cap || out_size > out_cap) return -1;
  memset(&status, 0, sizeof(status));
  Xpress9DecoderAttach(&status, decoder, in_buf, in_size);
  if (status.m_uStatus != Xpress9Status_OK) return -1;
  unsigned written_total = 0;
  unsigned remaining = 0;
  int result = 0;
  do {
    unsigned written = 0;
    unsigned needed = 0;
    remaining = Xpress9DecoderFetchDecompressedData(
        &status, decoder, out_buf + written_total, out_size - written_total, &written, &needed);
    if (status.m_uStatus != Xpress9Status_OK) {
      result = -1;
      break;
    }
    if (written == 0) break;
    written_total += written;
    if (remaining != 0 && written_total >= out_size) {
      result = -2;
      break;
    }
  } while (remaining != 0);
  XPRESS9_STATUS detach_status;
  memset(&detach_status, 0, sizeof(detach_status));
  Xpress9DecoderDetach(&detach_status, decoder, in_buf, in_size);
  if (result != 0) return result;
  if (detach_status.m_uStatus != Xpress9Status_OK) {
    status = detach_status;
    return -1;
  }
  return (int)written_total;
}
