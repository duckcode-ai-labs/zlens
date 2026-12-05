import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DataModelError, dataModelFraming, openDataModel, Xpress9Decoder } from './xpress9.js';
import { XPRESS9_WASM_HEX, XPRESS9_WASM_SHA256 } from './xpress9-wasm.js';

const FIXTURES = join(__dirname, '..', '..', 'test', 'fixtures', 'xpress9');
const fixture = (name: string) => readFileSync(join(FIXTURES, name));

/** The text both fixtures hold: a fixed-seed list of words (test/fixtures/xpress9/README.md). */
function xpress9FixtureText(): Buffer {
  const words = ['revenue', 'orders', 'customer', 'nation', 'region', 'ship', 'date', 'quantity', 'price', 'discount', 'supplier', 'part', 'market', 'segment', 'priority', 'clerk'];
  let seed = 20261204;
  const next = () => (seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff);
  let text = '';
  for (let row = 0; text.length < 120000; row += 1) {
    text += `row ${row}: ${words[next() % words.length]} ${words[next() % words.length]} ${next() % 9973}\n`;
  }
  return Buffer.from(text.slice(0, 120000), 'latin1');
}

const utf16Signature = (text: string, bytes: number) => {
  const signature = Buffer.alloc(bytes);
  signature.write(text, 'utf16le');
  return signature;
};

describe('the XPress9 decoder (Microsoft MIT code in WebAssembly)', () => {
  it('is the module its checksum names, with no imports: it reaches nothing outside its own memory', () => {
    const bytes = Buffer.from(XPRESS9_WASM_HEX, 'hex');
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(XPRESS9_WASM_SHA256);
    const module = new WebAssembly.Module(bytes);
    expect(WebAssembly.Module.imports(module)).toEqual([]);
    expect(WebAssembly.Module.exports(module).map((entry) => entry.name).sort()).toEqual(['memory', 'zx_decode', 'zx_init', 'zx_input', 'zx_line', 'zx_output', 'zx_start', 'zx_status']);
  });

  it('the fixtures hold the text the README says', () => {
    expect(createHash('sha256').update(xpress9FixtureText()).digest('hex')).toBe('3f7b0fb4060abc2194c1be5788241c8227944104469fdbb87fe6ad2bdf8b9c94');
  });

  it('reads one XPress9 stream: each chunk refers back to the ones before it', () => {
    const backup = openDataModel(fixture('single.bin'));
    expect(backup.framing).toBe('xpress9');
    expect(backup.size).toBe(120000);
    expect(backup.read(0, 120000).equals(xpress9FixtureText())).toBe(true);
  });

  it('reads the multithreaded framing: a prefix group, then main groups, each its own stream', () => {
    const backup = openDataModel(fixture('multi.bin'));
    expect(backup.framing).toBe('xpress9-multithreaded');
    expect(backup.size).toBe(120000);
    expect(backup.read(0, 120000).equals(xpress9FixtureText())).toBe(true);
  });

  it('reads any range, across chunks and groups, the same as the whole', () => {
    const text = xpress9FixtureText();
    for (const name of ['single.bin', 'multi.bin']) {
      // A fresh reader for each range: it decodes only the streams the range needs.
      for (const [start, end] of [[0, 1], [39990, 40010], [52499, 75001], [119000, 120000], [70000, 70000]] as const) {
        expect(openDataModel(fixture(name)).read(start, end).equals(text.subarray(start, end))).toBe(true);
      }
      const backup = openDataModel(fixture(name));
      expect(backup.read(100000, 100100).equals(text.subarray(100000, 100100))).toBe(true);
      expect(backup.read(10, 20).equals(text.subarray(10, 20))).toBe(true);
    }
  });

  it('names the three framings and nothing else', () => {
    expect(dataModelFraming(fixture('single.bin'))).toBe('xpress9');
    expect(dataModelFraming(fixture('multi.bin'))).toBe('xpress9-multithreaded');
    expect(dataModelFraming(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('STREAM_STORAGE_SIGNATURE_)!@#$%^&*(', 'utf16le'), Buffer.alloc(64)]))).toBe('uncompressed');
    expect(dataModelFraming(Buffer.from('PK\u0003\u0004 not a model'))).toBeNull();
    expect(() => openDataModel(Buffer.alloc(200))).toThrow(DataModelError);
  });

  it('an uncompressed backup is read as it is', () => {
    const stream = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('STREAM_STORAGE_SIGNATURE_)!@#$%^&*(', 'utf16le'), Buffer.from('the rest')]);
    const backup = openDataModel(stream);
    expect(backup.framing).toBe('uncompressed');
    expect(backup.read(stream.length - 8, stream.length).toString()).toBe('the rest');
    expect(() => backup.read(0, stream.length + 1)).toThrow(/points outside itself/);
  });

  it('says so when a compressed model is cut short or damaged, and never returns wrong bytes', () => {
    const single = fixture('single.bin');
    // Cut in the middle of the second chunk.
    expect(() => openDataModel(single.subarray(0, 12000))).toThrow(/ends in the middle of a chunk/);
    // A chunk that claims more than a model chunk holds.
    const huge = Buffer.from(single);
    huge.writeUInt32LE(0x7fffffff, 102);
    expect(() => openDataModel(huge)).toThrow(/more than a Power BI model chunk holds/);
    // Its first chunk's bytes scrambled: the decoder reports it, or the chunk's size does not match.
    const damaged = Buffer.from(single);
    for (let at = 102 + 8 + 16; at < 102 + 8 + 400; at += 1) damaged[at] = (damaged[at]! * 7 + 13) & 0xff;
    expect(() => openDataModel(damaged).read(0, 120000)).toThrow(DataModelError);
    // Multithreaded counts no Power BI model has.
    const counts = Buffer.from(fixture('multi.bin'));
    counts.writeBigUInt64LE(10_000_000n, 102);
    expect(() => openDataModel(counts)).toThrow(/chunk counts/);
    expect(() => openDataModel(utf16Signature('This backup was created using multithreaded XPrs9.', 120))).toThrow(/ends before its chunk counts/);
  });

  it('a decoder starts a new stream when told: the same chunk decodes the same twice', () => {
    const single = fixture('single.bin');
    const size = single.readUInt32LE(102);
    const compressed = single.subarray(110, 110 + single.readUInt32LE(106));
    const decoder = new Xpress9Decoder();
    decoder.start();
    const first = decoder.decode(compressed, size);
    decoder.start();
    expect(decoder.decode(compressed, size).equals(first)).toBe(true);
    expect(first.equals(xpress9FixtureText().subarray(0, size))).toBe(true);
    decoder.start();
    expect(() => decoder.decode(compressed, size - 1)).toThrow(/damaged/);
  });
});
