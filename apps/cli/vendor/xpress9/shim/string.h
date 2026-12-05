/* ZLens: minimal <string.h> for the freestanding WebAssembly build of XPress9.
 * The functions are defined in zlens-xpress9.c.
 * Copyright 2026 DuckCode AI Labs. Licensed under the Apache License 2.0. */
#ifndef ZLENS_SHIM_STRING_H
#define ZLENS_SHIM_STRING_H
#include <stddef.h>
void *memset(void *dst, int value, size_t size);
void *memcpy(void *dst, const void *src, size_t size);
void *memmove(void *dst, const void *src, size_t size);
#endif
