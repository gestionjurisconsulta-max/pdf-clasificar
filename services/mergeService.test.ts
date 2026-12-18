import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PDFDocument, degrees } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { UNLOCK_FAILED, createMergedPdf, isEncryptedPdfError, loadSourcePdf, unlockedCopy } from './mergeService';

/** PDF de `count` páginas, cada una con un tamaño distinto para poder
 *  identificarlas después por su anchura: la primera mide `baseWidth`. */
const buildSourcePdf = async (count: number, rotations: number[] = [], baseWidth = 100): Promise<ArrayBuffer> => {
  const doc = await PDFDocument.create();
  for (let i = 0; i < count; i++) {
    const page = doc.addPage([baseWidth + i, 200]);
    if (rotations[i]) page.setRotation(degrees(rotations[i]));
  }
  const bytes = await doc.save();
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
};

const widthsOf = async (bytes: Uint8Array): Promise<number[]> => {
  const doc = await PDFDocument.load(bytes);
  return doc.getPages().map(p => Math.round(p.getWidth()));
};

const rotationsOf = async (bytes: Uint8Array): Promise<number[]> => {
  const doc = await PDFDocument.load(bytes);
  return doc.getPages().map(p => p.getRotation().angle);
};

describe('createMergedPdf', () => {
  it('extracts only the requested pages, in the requested order', async () => {
    const source = await loadSourcePdf(await buildSourcePdf(5));
    const merged = await createMergedPdf([source], [
      { source: 0, index: 3, rotation: 0 },
      { source: 0, index: 0, rotation: 0 }
    ]);
    expect(await widthsOf(merged)).toEqual([103, 100]);
  });

  it('produces a single-page PDF for a one-page invoice', async () => {
    const source = await loadSourcePdf(await buildSourcePdf(3));
    const merged = await createMergedPdf([source], [{ source: 0, index: 1, rotation: 0 }]);
    expect(await widthsOf(merged)).toEqual([101]);
  });

  it('applies the rotation the user chose', async () => {
    const source = await loadSourcePdf(await buildSourcePdf(2));
    const merged = await createMergedPdf([source], [
      { source: 0, index: 0, rotation: 90 },
      { source: 0, index: 1, rotation: 0 }
    ]);
    expect(await rotationsOf(merged)).toEqual([90, 0]);
  });

  it('adds the user rotation to the page rotation the PDF already had', async () => {
    // Una página escaneada en horizontal ya trae /Rotate 90. Si el usuario la
    // gira otros 90, el resultado son 180: reemplazarla perdería la original.
    const source = await loadSourcePdf(await buildSourcePdf(1, [90]));
    const merged = await createMergedPdf([source], [{ source: 0, index: 0, rotation: 90 }]);
    expect(await rotationsOf(merged)).toEqual([180]);
  });

  it('keeps the original rotation when the user did not rotate', async () => {
    const source = await loadSourcePdf(await buildSourcePdf(1, [270]));
    const merged = await createMergedPdf([source], [{ source: 0, index: 0, rotation: 0 }]);
    expect(await rotationsOf(merged)).toEqual([270]);
  });

  it('wraps past 360 degrees', async () => {
    const source = await loadSourcePdf(await buildSourcePdf(1, [270]));
    const merged = await createMergedPdf([source], [{ source: 0, index: 0, rotation: 180 }]);
    expect(await rotationsOf(merged)).toEqual([90]);
  });

  it('joins pages from several source PDFs, in the requested order', async () => {
    const first = await loadSourcePdf(await buildSourcePdf(3));
    const second = await loadSourcePdf(await buildSourcePdf(3, [], 500));
    const merged = await createMergedPdf([first, second], [
      { source: 0, index: 2, rotation: 0 },
      { source: 1, index: 0, rotation: 90 },
      { source: 0, index: 0, rotation: 0 },
      { source: 1, index: 1, rotation: 0 }
    ]);
    expect(await widthsOf(merged)).toEqual([102, 500, 100, 501]);
    expect(await rotationsOf(merged)).toEqual([0, 90, 0, 0]);
  });

  it('can reuse one parsed source for many invoices', async () => {
    // Es justamente lo que hace el bucle de exportación: parsear el PDF una vez
    // y sacar de él decenas de facturas.
    const source = await loadSourcePdf(await buildSourcePdf(4));
    const first = await createMergedPdf([source], [{ source: 0, index: 0, rotation: 0 }]);
    const second = await createMergedPdf([source], [{ source: 0, index: 2, rotation: 0 }]);
    const third = await createMergedPdf([source], [{ source: 0, index: 1, rotation: 0 }, { source: 0, index: 3, rotation: 0 }]);

    expect(await widthsOf(first)).toEqual([100]);
    expect(await widthsOf(second)).toEqual([102]);
    expect(await widthsOf(third)).toEqual([101, 103]);
  });
});

/**
 * Tres hojas de 300, 301 y 302 puntos de ancho, la segunda con /Rotate 90, y en
 * cada una «Hoja N CIF B12345674». Cifradas con pypdf:
 *   PdfWriter(clone_from=base).encrypt(user_password, owner_password='propietario', algorithm)
 * con algorithm RC4-40 (como los de Euronet), AES-256, y AES-128 con la
 * contraseña de apertura «abc».
 */
const fixture = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(new URL(`./fixtures/${name}.pdf`, import.meta.url)));

const openView = (bytes: Uint8Array) => pdfjs.getDocument({ data: bytes, verbosity: 0 }).promise;

const textOf = async (bytes: Uint8Array): Promise<string[]> => {
  const doc = await openView(bytes);
  const pages: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const content = await (await doc.getPage(i)).getTextContent();
    pages.push(content.items.map(item => ('str' in item ? item.str : '')).join(''));
  }
  return pages;
};

describe('PDF cifrados que se abren sin contraseña', () => {
  it.each(['cifrado-rc4', 'cifrado-aes256'])('%s: pdf-lib no los lee', async name => {
    const bytes = fixture(name);
    const error = await loadSourcePdf(bytes.slice().buffer).catch(err => err);
    expect(isEncryptedPdfError(error)).toBe(true);
  });

  it.each(['cifrado-rc4', 'cifrado-aes256'])('%s: se trocean a partir de una copia sin cifrar', async name => {
    const copy = await unlockedCopy(await openView(fixture(name)));
    // Sin la hoja en blanco que se añade para quitar el cifrado.
    expect(copy.getPages().map(p => Math.round(p.getWidth()))).toEqual([300, 301, 302]);

    const merged = await createMergedPdf([copy], [
      { source: 0, index: 2, rotation: 0 },
      { source: 0, index: 1, rotation: 90 }
    ]);
    expect(await widthsOf(merged)).toEqual([302, 301]);
    // La segunda ya traía /Rotate 90: se suma el giro del usuario.
    expect(await rotationsOf(merged)).toEqual([0, 180]);
    expect(await textOf(merged)).toEqual(['Hoja 3 CIF B12345674', 'Hoja 2 CIF B12345674']);
  });
});

describe('PDF que piden contraseña para abrirse', () => {
  it('pdf.js lo dice con PasswordException, sin abrirlo', async () => {
    const error = await openView(fixture('con-contrasena')).catch(err => err);
    expect(error.name).toBe('PasswordException');
  });

  it('una copia que no se puede escribir da el aviso, no un error técnico', async () => {
    const view = await openView(fixture('cifrado-rc4'));
    // Su tipo no lo dice, pero pdf.js devuelve null cuando no puede escribirlo.
    view.extractPages = async () => null as unknown as Uint8Array;
    await expect(unlockedCopy(view)).rejects.toThrow(UNLOCK_FAILED);
  });
});
