import { createHash } from 'node:crypto';
import { XPRESS9_WASM_BASE64, XPRESS9_WASM_SHA256 } from './xpress9-wasm.js';

/**
 * A Power BI model backup, the `DataModel` entry of a .pbix, read a range at a
 * time. Power BI Desktop writes it in one of three framings:
 *
 * - uncompressed: the backup itself, starting with `STREAM_STORAGE_SIGNATURE_`;
 * - XPress9: a 102-byte signature, then chunks of `[uint32 size][uint32
 *   compressed size][data]`, all one XPress9 stream (each chunk may refer back
 *   to the ones before it);
 * - multithreaded XPress9: the signature, five uint64 counts, then groups of
 *   chunks (prefix groups, then main groups), each group its own stream.
 *
 * Chunks are decoded by Microsoft's XPress9 decoder compiled to WebAssembly
 * (`xpress9-wasm.ts`, built from `apps/cli/vendor/xpress9`): no native code,
 * no other program. Only what a read needs is decoded and kept, so a model
 * with gigabytes of data costs its decode time, not its size in memory.
 */

const SIGNATURE_BYTES = 102;
const XPRESS9 = 'This backup was created using XPress9 compression.';
const XPRESS9_MULTITHREADED = 'This backup was created using multithreaded XPrs9.';
const STREAM_STORAGE = 'STREAM_STORAGE_SIGNATURE_)!@#$%^&*(';

/** Largest backup ZLens decodes: a model's data, not just its definition, counts. */
export const MAX_BACKUP_BYTES = 4 * 1024 ** 3;
/** Power BI writes chunks of about 2 MB; a chunk that claims more is not a real one. */
const MAX_CHUNK_BYTES = 64 * 1024 * 1024;
/** A backup this small is kept whole once decoded. */
const KEEP_ALL_BYTES = 256 * 1024 * 1024;
/** Else the end is kept: the file list and the model's metadata are written last. */
const KEEP_TAIL_BYTES = 64 * 1024 * 1024;

export class DataModelError extends Error {}

export type DataModelFraming = 'uncompressed' | 'xpress9' | 'xpress9-multithreaded';

export interface BackupReader {
  readonly framing: DataModelFraming;
  /** The backup's size, uncompressed. */
  readonly size: number;
  /** Bytes [start, end) of the uncompressed backup. */
  read(start: number, end: number): Buffer;
}

interface Chunk {
  /** Where its bytes sit in the uncompressed backup. */
  offset: number;
  size: number;
  data: Buffer;
  /** The stream it belongs to, and its place in that stream. */
  stream: number;
  position: number;
}

/** How a `DataModel` entry is framed, from its first bytes; null when it is none of the three. */
export function dataModelFraming(stream: Buffer): DataModelFraming | null {
  if (stream.subarray(0, 72).toString('utf16le').includes(STREAM_STORAGE)) return 'uncompressed';
  const signature = stream.subarray(0, SIGNATURE_BYTES).toString('utf16le');
  if (signature.startsWith(XPRESS9)) return 'xpress9';
  if (signature.startsWith(XPRESS9_MULTITHREADED)) return 'xpress9-multithreaded';
  return null;
}

/** A reader over a .pbix `DataModel` entry. Throws `DataModelError` when its framing is unknown or damaged. */
export function openDataModel(stream: Buffer): BackupReader {
  const framing = dataModelFraming(stream);
  if (!framing) throw new DataModelError('Its model is in a format ZLens does not know (no backup or XPress9 signature).');
  if (framing === 'uncompressed') {
    return {
      framing,
      size: stream.length,
      read: (start, end) => {
        checkRange(start, end, stream.length);
        return stream.subarray(start, end);
      },
    };
  }
  const chunks = framing === 'xpress9' ? singleStreamChunks(stream) : multithreadedChunks(stream);
  return new XPress9Backup(framing, chunks);
}

function checkRange(start: number, end: number, size: number): void {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > size) {
    throw new DataModelError(`Its model backup points outside itself (bytes ${start} to ${end} of ${size}).`);
  }
}

// ── Framing ─────────────────────────────────────────────────────────────────

class ChunkList {
  readonly chunks: Chunk[] = [];
  private offset = 0;
  private positions = new Map<number, number>();

  add(stream: number, size: number, data: Buffer): void {
    if (size > MAX_CHUNK_BYTES) throw new DataModelError(`Its model has a chunk of ${size} bytes, more than a Power BI model chunk holds.`);
    if (this.offset + size > MAX_BACKUP_BYTES) throw new DataModelError(`Its model is larger than ZLens reads (${MAX_BACKUP_BYTES / 1024 ** 3} GB uncompressed).`);
    const position = this.positions.get(stream) ?? 0;
    this.positions.set(stream, position + 1);
    if (size > 0) this.chunks.push({ offset: this.offset, size, data, stream, position });
    this.offset += size;
  }
}

/** Reads `[uint32 size][uint32 compressed size][data]` at `at`; null at the end of the entry. */
function chunkAt(stream: Buffer, at: number): { size: number; data: Buffer; next: number } | null {
  if (at === stream.length) return null;
  if (at + 8 > stream.length) throw new DataModelError('Its compressed model ends in the middle of a chunk.');
  const size = stream.readUInt32LE(at);
  const compressed = stream.readUInt32LE(at + 4);
  if (at + 8 + compressed > stream.length) throw new DataModelError('Its compressed model ends in the middle of a chunk.');
  return { size, data: stream.subarray(at + 8, at + 8 + compressed), next: at + 8 + compressed };
}

function singleStreamChunks(stream: Buffer): Chunk[] {
  const list = new ChunkList();
  let at = SIGNATURE_BYTES;
  for (let chunk = chunkAt(stream, at); chunk; chunk = chunkAt(stream, at)) {
    list.add(0, chunk.size, chunk.data);
    at = chunk.next;
  }
  return list.chunks;
}

function multithreadedChunks(stream: Buffer): Chunk[] {
  if (stream.length < SIGNATURE_BYTES + 40) throw new DataModelError('Its compressed model ends before its chunk counts.');
  const count = (index: number) => {
    const value = stream.readBigUInt64LE(SIGNATURE_BYTES + index * 8);
    if (value > 1_000_000n) throw new DataModelError('Its compressed model has chunk counts no Power BI model has.');
    return Number(value);
  };
  const mainChunksPerThread = count(0);
  const prefixChunksPerThread = count(1);
  const prefixThreads = count(2);
  const mainThreads = count(3);
  const list = new ChunkList();
  let at = SIGNATURE_BYTES + 40;
  let streamIndex = 0;
  // Prefix groups come first in the entry and in the backup, then main groups.
  for (const [threads, perThread] of [[prefixThreads, prefixChunksPerThread], [mainThreads, mainChunksPerThread]] as const) {
    for (let thread = 0; thread < threads; thread += 1, streamIndex += 1) {
      for (let index = 0; index < perThread; index += 1) {
        const chunk = chunkAt(stream, at);
        // The last group may stop short of its count where the entry ends.
        if (!chunk) return list.chunks;
        list.add(streamIndex, chunk.size, chunk.data);
        at = chunk.next;
      }
    }
  }
  return list.chunks;
}

// ── Decoding ────────────────────────────────────────────────────────────────

let compiledDecoder: WebAssembly.Module | undefined;

/** The decoder's WebAssembly module, compiled once and checked against its SHA-256. */
function decoderModule(): WebAssembly.Module {
  if (compiledDecoder) return compiledDecoder;
  const bytes = Buffer.from(XPRESS9_WASM_BASE64, 'base64');
  if (createHash('sha256').update(bytes).digest('hex') !== XPRESS9_WASM_SHA256) {
    throw new DataModelError('The XPress9 decoder built into ZLens does not match its checksum.');
  }
  compiledDecoder = new WebAssembly.Module(bytes);
  return compiledDecoder;
}

interface DecoderExports {
  memory: WebAssembly.Memory;
  zx_init(): number;
  zx_start(): number;
  zx_input(size: number): number;
  zx_output(size: number): number;
  zx_decode(inSize: number, outSize: number): number;
  zx_status(): number;
  zx_line(): number;
}

/** One XPress9 decoder: a WebAssembly instance with its own memory. */
export class Xpress9Decoder {
  private readonly exports: DecoderExports;

  constructor() {
    this.exports = new WebAssembly.Instance(decoderModule(), {}).exports as unknown as DecoderExports;
    const status = this.exports.zx_init();
    if (status !== 0) throw new DataModelError(`The XPress9 decoder could not start (status ${status}).`);
  }

  /** Starts a new stream: what follows does not refer back to earlier chunks. */
  start(): void {
    const status = this.exports.zx_start();
    if (status !== 0) throw new DataModelError(`The XPress9 decoder could not start a stream (status ${status}).`);
  }

  /** One chunk of the current stream, which must decode to exactly `size` bytes. */
  decode(compressed: Buffer, size: number): Buffer {
    const x = this.exports;
    const input = x.zx_input(Math.max(1, compressed.length));
    const output = x.zx_output(Math.max(1, size));
    if (!input || !output) throw new DataModelError('The XPress9 decoder ran out of memory.');
    new Uint8Array(x.memory.buffer, input, compressed.length).set(compressed);
    const written = x.zx_decode(compressed.length, size);
    if (written !== size) {
      const why = written === -2 ? 'more data than its header says' : written < 0 ? `XPress9 status ${x.zx_status()} at line ${x.zx_line()}` : `${written} bytes, not ${size}`;
      throw new DataModelError(`Its compressed model is damaged: a chunk decodes to ${why}.`);
    }
    return Buffer.from(new Uint8Array(x.memory.buffer, output, size));
  }
}

class XPress9Backup implements BackupReader {
  readonly size: number;
  private readonly kept = new Map<number, Buffer>();
  private decoder: Xpress9Decoder | undefined;

  constructor(readonly framing: DataModelFraming, private readonly chunks: Chunk[]) {
    const last = chunks[chunks.length - 1];
    this.size = last ? last.offset + last.size : 0;
  }

  read(start: number, end: number): Buffer {
    checkRange(start, end, this.size);
    if (start === end) return Buffer.alloc(0);
    const first = this.chunkIndexAt(start);
    const last = this.chunkIndexAt(end - 1);
    const missing: number[] = [];
    for (let index = first; index <= last; index += 1) if (!this.kept.has(index)) missing.push(index);
    if (missing.length) this.decodeFor(missing, start, end);
    const parts: Buffer[] = [];
    for (let index = first; index <= last; index += 1) {
      const chunk = this.chunks[index]!;
      const data = this.kept.get(index)!;
      parts.push(data.subarray(Math.max(0, start - chunk.offset), Math.min(chunk.size, end - chunk.offset)));
    }
    return parts.length === 1 ? parts[0]! : Buffer.concat(parts);
  }

  private chunkIndexAt(offset: number): number {
    let low = 0;
    let high = this.chunks.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (this.chunks[middle]!.offset <= offset) low = middle;
      else high = middle - 1;
    }
    return low;
  }

  /** Decodes each stream that holds a missing chunk from its start, keeping what this and later reads need. */
  private decodeFor(missing: number[], start: number, end: number): void {
    const decoder = (this.decoder ??= new Xpress9Decoder());
    const lastOfStream = new Map<number, number>();
    for (const index of missing) {
      const chunk = this.chunks[index]!;
      lastOfStream.set(chunk.stream, Math.max(lastOfStream.get(chunk.stream) ?? -1, index));
    }
    for (const [stream, lastIndex] of [...lastOfStream.entries()].sort((a, b) => a[0] - b[0])) {
      decoder.start();
      for (let index = 0; index <= lastIndex; index += 1) {
        const chunk = this.chunks[index]!;
        if (chunk.stream !== stream) continue;
        const data = decoder.decode(chunk.data, chunk.size);
        if (!this.kept.has(index) && this.keeps(chunk, start, end)) this.kept.set(index, data);
      }
    }
  }

  private keeps(chunk: Chunk, start: number, end: number): boolean {
    const chunkEnd = chunk.offset + chunk.size;
    return this.size <= KEEP_ALL_BYTES
      || (chunk.offset < end && chunkEnd > start)
      || chunk.offset < 4096
      || chunkEnd > this.size - KEEP_TAIL_BYTES;
  }
}
