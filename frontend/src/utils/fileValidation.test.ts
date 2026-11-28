import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  checkFileCount,
  hashFile,
  MAX_BULK_FILES,
  MAX_FILE_SIZE_BYTES,
  recordUploadedDocument,
  sanitizeFilename,
  validateFiles,
} from './fileValidation';

const PDF = [0x25, 0x50, 0x44, 0x46, 0x2d, 0x31];
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01];
const JPEG = [0xff, 0xd8, 0xff, 0xe0, 0x00];

function makeFile(bytes: number[], name: string, type = ''): File {
  return new File([new Uint8Array(bytes)], name, { type });
}

// Node's own (file-less) localStorage can shadow jsdom's, so the dedup store gets an in-memory one.
// jsdom's Blob has no arrayBuffer(), which the module reads bytes with; FileReader gives the same bytes.
function readBytes(this: Blob): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(this);
  });
}

beforeEach(() => {
  if (typeof (Blob.prototype as Partial<Blob>).arrayBuffer !== 'function') Blob.prototype.arrayBuffer = readBytes;
  const store = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, String(value)),
    removeItem: (key: string) => void store.delete(key),
    clear: () => store.clear(),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('sanitizeFilename', () => {
  it('keeps a safe name', () => {
    expect(sanitizeFilename('Payslip (March) 2026-1.pdf')).toBe('Payslip (March) 2026-1.pdf');
  });

  it('strips path segments of both kinds', () => {
    expect(sanitizeFilename('C:\\Users\\me\\a.pdf')).toBe('a.pdf');
    expect(sanitizeFilename('/etc/passwd')).toBe('passwd');
  });

  it('collapses traversal dots', () => {
    expect(sanitizeFilename('..a..b.pdf')).toBe('.a.b.pdf');
  });

  it('replaces unsafe characters with underscores', () => {
    expect(sanitizeFilename('a<b>:"c*?.pdf')).toBe('a_b___c__.pdf');
  });

  it.each(['', '   ', '.', '..', 'dir/', '/'])('rejects an empty result (%j)', (name) => {
    expect(sanitizeFilename(name)).toBeNull();
  });

  it('truncates a long stem but keeps the extension and a 200 character total', () => {
    const result = sanitizeFilename(`${'a'.repeat(300)}.pdf`);
    expect(result).toHaveLength(200);
    expect(result?.endsWith('.pdf')).toBe(true);
  });

  it('truncates a long name without an extension', () => {
    expect(sanitizeFilename('b'.repeat(300))).toBe('b'.repeat(200));
  });
});

describe('checkFileCount', () => {
  it('allows up to the maximum', () => {
    expect(checkFileCount(Array.from({ length: MAX_BULK_FILES }, () => makeFile(PDF, 'a.pdf')))).toBeNull();
  });

  it('names the count and the limit when over', () => {
    const files = Array.from({ length: MAX_BULK_FILES + 1 }, () => makeFile(PDF, 'a.pdf'));
    expect(checkFileCount(files)).toBe(
      `Too many files selected (${MAX_BULK_FILES + 1}). Maximum is ${MAX_BULK_FILES} per upload.`,
    );
  });
});

describe('hashFile', () => {
  it('gives the SHA-256 hex digest', async () => {
    const file = new File(['abc'], 'a.txt');
    expect(await hashFile(file)).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});

describe('validateFiles', () => {
  it('accepts PDF, PNG and JPEG by their bytes and sends the sniffed type, not the claimed one', async () => {
    const files = [
      makeFile(PDF, 'a.pdf', 'text/plain'),
      makeFile(PNG, 'b.png', 'application/pdf'),
      makeFile(JPEG, 'c.jpg'),
    ];
    const result = await validateFiles(files, 'case-1', null);
    expect(result.rejected).toEqual([]);
    expect(result.ok.map((v) => v.uploadFile.type)).toEqual(['application/pdf', 'image/png', 'image/jpeg']);
    expect(result.ok.map((v) => v.originalName)).toEqual(['a.pdf', 'b.png', 'c.jpg']);
    expect(result.ok[0].hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('uploads under the sanitized name and keeps the original name for display', async () => {
    const result = await validateFiles([makeFile(PDF, '../my<file>.pdf')], 'case-1', null);
    expect(result.ok[0].uploadFile.name).toBe('my_file_.pdf');
    expect(result.ok[0].originalName).toBe('../my<file>.pdf');
  });

  it('rejects an empty file', async () => {
    const file = new File([], 'a.pdf');
    const result = await validateFiles([file], 'case-1', null);
    expect(result.rejected).toEqual([{ file, issue: { type: 'empty' } }]);
  });

  it('rejects a file over the size limit and accepts one at it', async () => {
    const big = makeFile(PDF, 'big.pdf');
    Object.defineProperty(big, 'size', { value: MAX_FILE_SIZE_BYTES + 1 });
    const edge = makeFile(PDF, 'edge.pdf');
    Object.defineProperty(edge, 'size', { value: MAX_FILE_SIZE_BYTES });

    const tooLarge = await validateFiles([big], 'case-1', null);
    expect(tooLarge.rejected[0].issue).toEqual({ type: 'too-large' });
    const atLimit = await validateFiles([edge], 'case-1', null);
    expect(atLimit.rejected).toEqual([]);
  });

  it('rejects an unusable filename before reading the bytes', async () => {
    const result = await validateFiles([makeFile(PDF, '..')], 'case-1', null);
    expect(result.rejected[0].issue).toEqual({ type: 'invalid-filename' });
  });

  it('rejects content whose bytes are not PDF, PNG or JPEG, whatever the name or type says', async () => {
    const result = await validateFiles([makeFile([0x4d, 0x5a, 0x90, 0x00], 'evil.pdf', 'application/pdf')], 'c', null);
    expect(result.rejected[0].issue).toEqual({ type: 'invalid-signature' });
  });

  it('rejects a file shorter than a signature', async () => {
    const result = await validateFiles([makeFile([0x25, 0x50], 'short.pdf')], 'c', null);
    expect(result.rejected[0].issue).toEqual({ type: 'invalid-signature' });
  });

  it('rejects the same content twice in one batch, whatever the names', async () => {
    const result = await validateFiles([makeFile(PDF, 'a.pdf'), makeFile(PDF, 'b.pdf')], 'case-1', null);
    expect(result.ok).toHaveLength(1);
    expect(result.rejected[0].file.name).toBe('b.pdf');
    expect(result.rejected[0].issue).toEqual({ type: 'duplicate' });
  });

  it('keeps the other files of a batch when one is rejected', async () => {
    const result = await validateFiles([new File([], 'e.pdf'), makeFile(PNG, 'ok.png')], 'case-1', null);
    expect(result.ok.map((v) => v.originalName)).toEqual(['ok.png']);
    expect(result.rejected).toHaveLength(1);
  });

  describe('against earlier uploads', () => {
    async function hashOf(bytes: number[]): Promise<string> {
      return hashFile(makeFile(bytes, 'x.pdf'));
    }

    it('rejects a file already uploaded to the same case', async () => {
      recordUploadedDocument('case-1', 'doc-1', await hashOf(PDF));
      const result = await validateFiles([makeFile(PDF, 'again.pdf')], 'case-1', null);
      expect(result.rejected[0].issue).toEqual({ type: 'duplicate' });
    });

    it('does not mix up cases', async () => {
      recordUploadedDocument('case-1', 'doc-1', await hashOf(PDF));
      const result = await validateFiles([makeFile(PDF, 'again.pdf')], 'case-2', null);
      expect(result.ok).toHaveLength(1);
    });

    it('counts a recorded upload while the snapshot has not arrived (null)', async () => {
      recordUploadedDocument('case-1', 'doc-1', await hashOf(PDF));
      const result = await validateFiles([makeFile(PDF, 'a.pdf')], 'case-1', null);
      expect(result.ok).toHaveLength(0);
    });

    it('counts it while its document is still live', async () => {
      recordUploadedDocument('case-1', 'doc-1', await hashOf(PDF));
      const result = await validateFiles([makeFile(PDF, 'a.pdf')], 'case-1', new Set(['doc-1']));
      expect(result.ok).toHaveLength(0);
    });

    it('frees the file once its document left the case, and forgets the record', async () => {
      recordUploadedDocument('case-1', 'doc-1', await hashOf(PDF));
      const result = await validateFiles([makeFile(PDF, 'a.pdf')], 'case-1', new Set(['doc-2']));
      expect(result.ok).toHaveLength(1);
      expect(localStorage.getItem('uploaded-documents:case-1')).toBeNull();
    });

    it('forgets only the documents that are gone', async () => {
      recordUploadedDocument('case-1', 'doc-1', await hashOf(PDF));
      recordUploadedDocument('case-1', 'doc-2', await hashOf(PNG));
      await validateFiles([], 'case-1', new Set(['doc-2']));
      expect(JSON.parse(localStorage.getItem('uploaded-documents:case-1') ?? '{}')).toEqual({
        'doc-2': await hashOf(PNG),
      });
    });

    it('treats unreadable stored data as nothing uploaded', async () => {
      localStorage.setItem('uploaded-documents:case-1', '{not json');
      const result = await validateFiles([makeFile(PDF, 'a.pdf')], 'case-1', null);
      expect(result.ok).toHaveLength(1);
    });
  });
});
