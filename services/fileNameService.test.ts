import { describe, expect, it } from 'vitest';
import { sanitizeName, sourceTags } from './fileNameService';

describe('sanitizeName', () => {
  it('leaves a normal company name untouched', () => {
    expect(sanitizeName('Construcciones Pérez S.L')).toBe('Construcciones Pérez S.L');
  });

  it('replaces characters Windows rejects in a path', () => {
    expect(sanitizeName('Aceros / Metales: "Norte" <2024>')).toBe('Aceros - Metales- -Norte- -2024-');
  });

  it('strips trailing dots and spaces, which Windows silently drops', () => {
    expect(sanitizeName('Empresa S.L.  ')).toBe('Empresa S.L');
  });

  it('never produces "." or ".." as a folder name', () => {
    expect(sanitizeName('.')).toBe('Sin nombre');
    expect(sanitizeName('..')).toBe('Sin nombre');
  });

  it('falls back to a placeholder for empty or whitespace-only names', () => {
    expect(sanitizeName('')).toBe('Sin nombre');
    expect(sanitizeName('   ')).toBe('Sin nombre');
  });

  it('does not let an invoice number escape its folder via path traversal', () => {
    expect(sanitizeName('../../etc/passwd')).not.toContain('/');
    expect(sanitizeName('..\\..\\Windows')).not.toContain('\\');
  });
});

describe('sourceTags', () => {
  it('uses the file name without its extension', () => {
    expect(sourceTags(['Ruibal marzo.pdf', 'Abril.PDF'])).toEqual(['Ruibal marzo', 'Abril']);
  });

  it('tells apart files with the same name, which would overwrite each other', () => {
    expect(sourceTags(['factura.pdf', 'Factura.pdf', 'factura.pdf'])).toEqual(['factura', 'Factura (2)', 'factura (3)']);
  });

  it('does not collide with a file already named like a generated tag', () => {
    const tags = sourceTags(['a.pdf', 'a (2).pdf', 'a.pdf']);
    expect(new Set(tags).size).toBe(3);
  });
});
