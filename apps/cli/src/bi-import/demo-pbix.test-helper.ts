import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * The fixture is the report part of a .pbix the Power BI service downloaded
 * (30 Nov 2026 demo: TPC-H data typed in, one page filtered on SHIP_YEAR is
 * 1997): its PBIR JSON with neutral page, visual and filter names, and no
 * Connections, DataModel or theme. The test packs it as a .pbix again.
 */
const FIXTURE = join(__dirname, '..', '..', 'test', 'fixtures', 'powerbi-pbix', 'net-revenue-by-nation-1997');

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** A stored zip, as a .pbix is. */
export function zip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt32LE(crc32(entry.data), 14);
    local.writeUInt32LE(entry.data.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt32LE(crc32(entry.data), 16);
    central.writeUInt32LE(entry.data.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, entry.data);
    centrals.push(central, name);
    offset += local.length + name.length + entry.data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

export const utf16 = (text: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);

function fixtureFiles(): Array<{ name: string; data: Buffer }> {
  const files: Array<{ name: string; data: Buffer }> = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else files.push({ name: relative(FIXTURE, path).split('\\').join('/'), data: readFileSync(path) });
    }
  };
  walk(FIXTURE);
  return files.sort((a, b) => a.name.localeCompare(b.name));
}

/** The demo .pbix: its report, a stand-in for the compressed model, and the parts around them. */
export function demoPbix(withModel = true): Buffer {
  return zip([
    { name: 'Version', data: Buffer.from('1.32', 'utf16le') },
    { name: '[Content_Types].xml', data: Buffer.from('<?xml version="1.0" encoding="utf-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="json" ContentType="" /></Types>') },
    ...(withModel ? [{ name: 'DataModel', data: utf16('STREAM_STORAGE_SIGNATURE_)!@#$%^&*(not a real model') }] : []),
    ...fixtureFiles(),
  ]);
}


/** The demo report with a model of the test's own (`DataModel`), or with a `Connections` entry and no model (a thin report). */
export function demoPbixWith(parts: { dataModel?: Buffer; connections?: unknown }): Buffer {
  return zip([
    { name: 'Version', data: Buffer.from('1.32', 'utf16le') },
    ...(parts.dataModel ? [{ name: 'DataModel', data: parts.dataModel }] : []),
    ...(parts.connections !== undefined ? [{ name: 'Connections', data: Buffer.from(JSON.stringify(parts.connections), 'utf8') }] : []),
    ...fixtureFiles(),
  ]);
}

/** The demo report's own files (`Report/definition/…`), to pack another way: in a PBIP project. */
export function demoReportFiles(): Array<{ name: string; data: Buffer }> {
  return fixtureFiles();
}
