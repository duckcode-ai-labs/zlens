/* Writes XPress9 test streams of plaintext.txt in the two .pbix DataModel framings, or (`fixgen model <in> <out>`)
   one file as a single XPress9 stream of 16 KB chunks. Test fixtures only. */
#include <stdio.h>
#include <stdint.h>
#include "xpress9.h"
static void *alloc_fn(void *c, int n) { (void)c; return malloc((size_t)n); }
static void free_fn(void *c, void *p) { (void)c; free(p); }
static XPRESS9_ENCODER enc;
static void start(void) {
  XPRESS9_STATUS st = {0}; XPRESS9_ENCODER_PARAMS p = {0};
  p.m_cbSize = sizeof(p); p.m_uMaxStreamLength = 1u << 30; p.m_uMtfEntryCount = 4; p.m_uLookupDepth = 9;
  p.m_uOptimizationLevel = 0; p.m_uPtrMinMatchLength = 4; p.m_uMtfMinMatchLength = 2; p.m_uWindowSizeLog2 = 22;
  Xpress9EncoderStartSession(&st, enc, &p, 1); if (st.m_uStatus) { fprintf(stderr, "start %u\n", st.m_uStatus); exit(1); }
}
static void chunk(FILE *f, const unsigned char *src, unsigned n) {
  static unsigned char out[1 << 20]; unsigned total = 0; XPRESS9_STATUS st = {0};
  Xpress9EncoderAttach(&st, enc, src, n, 1); if (st.m_uStatus) { fprintf(stderr, "attach %u\n", st.m_uStatus); exit(1); }
  for (;;) {
    unsigned promised = Xpress9EncoderCompress(&st, enc, NULL, NULL); if (st.m_uStatus) { fprintf(stderr, "compress %u\n", st.m_uStatus); exit(1); }
    if (!promised) break;
    unsigned more; do { unsigned got = 0; more = Xpress9EncoderFetchCompressedData(&st, enc, out + total, sizeof(out) - total, &got); total += got; } while (more);
  }
  Xpress9EncoderDetach(&st, enc, src, n);
  uint32_t h[2] = { n, total }; fwrite(h, 4, 2, f); fwrite(out, 1, total, f);
}
static void signature(FILE *f, const char *text) {
  unsigned char sig[102] = {0}; for (int i = 0; text[i] && i < 51; i++) sig[2 * i] = (unsigned char)text[i]; fwrite(sig, 1, 102, f);
}
int main(int argc, char **argv) {
  if (argc == 4) {
    static unsigned char data[1 << 22]; FILE *in = fopen(argv[2], "rb"); size_t size = fread(data, 1, sizeof(data), in); fclose(in);
    XPRESS9_STATUS st = {0};
    enc = Xpress9EncoderCreate(&st, NULL, alloc_fn, 22, 0); if (!enc || st.m_uStatus) { fprintf(stderr, "create %u\n", st.m_uStatus); return 1; }
    FILE *out = fopen(argv[3], "wb"); signature(out, "This backup was created using XPress9 compression."); start();
    for (size_t at = 0; at < size; at += 16384) chunk(out, data + at, (unsigned)(size - at < 16384 ? size - at : 16384));
    fclose(out); Xpress9EncoderDestroy(&st, enc, NULL, free_fn); printf("model %zu\n", size); return 0;
  }
  static unsigned char text[200000]; FILE *in = fopen("plaintext.txt", "rb"); size_t n = fread(text, 1, sizeof(text), in); fclose(in);
  XPRESS9_STATUS st = {0};
  enc = Xpress9EncoderCreate(&st, NULL, alloc_fn, 22, 0); if (!enc || st.m_uStatus) { fprintf(stderr, "create %u\n", st.m_uStatus); return 1; }
  FILE *s = fopen("single.bin", "wb"); signature(s, "This backup was created using XPress9 compression."); start();
  chunk(s, text, 40000); chunk(s, text + 40000, 40000); chunk(s, text + 80000, (unsigned)n - 80000); fclose(s);
  FILE *m = fopen("multi.bin", "wb"); signature(m, "This backup was created using multithreaded XPrs9.");
  uint64_t hdr[5] = { 2, 1, 1, 2, 22500 }; fwrite(hdr, 8, 5, m);
  start(); chunk(m, text, 30000);
  start(); chunk(m, text + 30000, 22500); chunk(m, text + 52500, 22500);
  start(); chunk(m, text + 75000, 22500); chunk(m, text + 97500, (unsigned)n - 97500);
  fclose(m);
  Xpress9EncoderDestroy(&st, enc, NULL, free_fn);
  printf("plaintext %zu\n", n); return 0;
}
