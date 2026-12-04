import { describe, expect, it } from 'vitest';
import { importableUpload, importUploadAccept, isPowerBiWholeReport, setPowerBiWholeReport, uploadAsBase64 } from './powerbi-whole-report-mode';

describe('Import upload and the powerBiWholeReport switch', () => {
  it('off (the standard version), takes exactly the files it always did', () => {
    expect(isPowerBiWholeReport()).toBe(false);
    expect(importUploadAccept(false)).toBe('.sql,.twb,.twbx,.pbit,.pbix,.tmdl,.bim,text/sql,text/plain');
    for (const name of ['a.sql', 'a.twb', 'a.twbx', 'a.pbit', 'a.pbix', 'a.tmdl', 'model.bim']) expect(importableUpload(name, false)).toBe(true);
    expect(importableUpload('project.zip', false)).toBe(false);
    expect(uploadAsBase64('project.zip', false)).toBe(false);
    expect(['a.twbx', 'a.pbit', 'a.pbix', 'a.sql'].map((name) => uploadAsBase64(name, false))).toEqual([true, true, true, false]);
  });

  it('on (the ZLens app for Snowflake), also takes a .zip of Power BI projects, sent as bytes', () => {
    setPowerBiWholeReport(true);
    expect(isPowerBiWholeReport()).toBe(true);
    expect(importUploadAccept(true)).toBe('.sql,.twb,.twbx,.pbit,.pbix,.tmdl,.bim,.zip,text/sql,text/plain');
    expect(importableUpload('Sales project.ZIP', true)).toBe(true);
    expect(uploadAsBase64('project.zip', true)).toBe(true);
    setPowerBiWholeReport(false);
  });
});
