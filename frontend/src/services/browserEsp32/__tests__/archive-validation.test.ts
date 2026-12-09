// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { validateArchive } from '../archiveValidation';
import sha256 from '../vendor/js-sha256.js';

const enc = new TextEncoder();
type Entry = { name: string; type?: string; data?: string; link?: string; change?: (h: Uint8Array) => void };
function tar(entries: Entry[], endings = 2): Blob {
  const pieces: Uint8Array[] = [];
  for (const entry of entries) {
    const h = new Uint8Array(512);
    const put = (offset: number, value: string) => h.set(enc.encode(value), offset);
    const data = enc.encode(entry.data ?? '');
    put(0, entry.name); put(100, '0000644\0'); put(108, '0000000\0'); put(116, '0000000\0');
    put(124, data.length.toString(8).padStart(11, '0') + '\0'); put(136, '00000000000\0');
    h.fill(32, 148, 156); put(156, entry.type ?? '0'); put(157, entry.link ?? ''); put(257, 'ustar\0'); put(263, '00');
    entry.change?.(h);
    const sum = h.reduce((a, b) => a + b, 0); put(148, sum.toString(8).padStart(6, '0') + '\0 ');
    pieces.push(h); if (data.length) { const block = new Uint8Array(Math.ceil(data.length / 512) * 512); block.set(data); pieces.push(block); }
  }
  pieces.push(new Uint8Array(endings * 512));
  return new Blob(pieces as BlobPart[]);
}

describe('strict local tar validation', () => {
  it('accepts files, directories and GNU long names', async () => {
    const long = 'dir/' + 'a'.repeat(110);
    expect(await validateArchive(tar([{name:'./',type:'5'}, {name:'./dir/',type:'5'}, {name:'././@LongLink',type:'L',data:long+'\0'}, {name:'dir/placeholder',data:'ok'}]))).toEqual({entries:3});
  });
  it.each(['../a', '/abs', 'a/../b', 'a//b', 'a\\b', 'C:/x', 'a/\u0001'])('rejects unsafe path %s', async (name) => {
    await expect(validateArchive(tar([{name}]))).rejects.toThrow();
  });
  it.each(['1','2','3','4','6','x','g','K'])('rejects unsupported entry type %s', async type => {
    await expect(validateArchive(tar([{name:'a', type}]))).rejects.toThrow();
  });
  it('rejects nonempty link fields, duplicate aliases, file ancestors in either order', async () => {
    for (const entries of [
      [{name:'a',link:'target'}], [{name:'a'}, {name:'./a'}],
      [{name:'a'}, {name:'a/b'}], [{name:'a/b'}, {name:'a'}],
      [{name:'a/',type:'5',data:'x'}], [{name:'a/'}],
    ]) await expect(validateArchive(tar(entries))).rejects.toThrow();
  });
  it('rejects malformed GNU names, checksum, numeric fields, padding and endings', async () => {
    const malformed = [
      tar([{name:'././@LongLink',type:'L',data:'abc'}]),
      tar([{name:'././@LongLink',type:'L',data:'abc\0'}]),
      tar([{name:'a',change:h=>h.set(enc.encode('000\0BAD\0'),100)}]),
      tar([{name:'a'}],1), tar([{name:'a'}],0),
    ];
    const badChecksum = new Uint8Array(await tar([{name:'a'}]).arrayBuffer()); badChecksum[0] ^= 1; malformed.push(new Blob([badChecksum]));
    const badPadding = new Uint8Array(await tar([{name:'a',data:'x'}]).arrayBuffer()); badPadding[513] = 1; malformed.push(new Blob([badPadding]));
    for (const sample of malformed) await expect(validateArchive(sample)).rejects.toThrow();
  });
  it('bounds total archive size before reading', async () => {
    await expect(validateArchive({size:192747521} as Blob)).rejects.toThrow();
  });
  it('bounds depth and accumulated path metadata', async () => {
    const deep = 'x/'.repeat(65) + 'f';
    await expect(validateArchive(tar([{name:'././@LongLink',type:'L',data:deep+'\0'}, {name:'x'}]))).rejects.toThrow();
    const entries = Array.from({length:4000}, (_, i) => ({name: `${String(i).padStart(5,'0')}${'a'.repeat(65)}`}));
    await expect(validateArchive(tar(entries))).rejects.toThrow('Too many tar path bytes');
  });
});

describe('vendored incremental SHA-256', () => {
  it('matches independent Node crypto at padding and chunk boundaries', () => {
    for (const n of [0,1,55,56,63,64,65,511,512,513,1048593]) {
      const bytes = Uint8Array.from({length:n}, (_, i) => i % 251);
      const expected = createHash('sha256').update(bytes).digest('hex');
      const h = sha256.create();
      for (let i=0;i<n;i+=37) h.update(bytes.subarray(i,i+37));
      expect(h.hex()).toBe(expected);
    }
  });
});
