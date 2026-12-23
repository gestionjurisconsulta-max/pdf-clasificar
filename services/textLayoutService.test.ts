import { describe, expect, it } from 'vitest';
import { PDFDocument, StandardFonts, degrees } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { layoutText, type TextPiece } from './textLayoutService';
import { groupByContinuation } from './continuationService';

/** Viewport de una página sin girar de 800 puntos de alto: da la vuelta al eje Y. */
const VIEWPORT = [1, 0, 0, -1, 0, 800];

/** Trozo de 10 puntos de cuerpo con la base en (x, y), con la Y desde arriba. */
const piece = (str: string, x: number, y: number, width = str.length * 5): TextPiece =>
  ({ str, transform: [10, 0, 0, 10, x, 800 - y], width, height: 10 });

describe('layoutText', () => {
  it('separa las líneas y las ordena de arriba abajo', () => {
    expect(layoutText([piece('segunda', 50, 120), piece('primera', 50, 100)], VIEWPORT)).toBe('primera\nsegunda');
  });

  it('ordena las columnas de una línea aunque el PDF las escriba al revés', () => {
    const columnas = [piece('1/1', 400, 100), piece('CLIENTE', 200, 101), piece('262000663', 50, 100)];
    expect(layoutText(columnas, VIEWPORT)).toBe('262000663 CLIENTE 1/1');
  });

  it('no parte una palabra que llega en dos trozos', () => {
    expect(layoutText([piece('F-2026-', 50, 100, 40), piece('0042', 90.5, 100)], VIEWPORT)).toBe('F-2026-0042');
  });

  it('respeta los espacios que llegan como trozo suelto y sin anchura', () => {
    const trozos = [piece('CIF', 50, 100, 15), { ...piece(' ', 65, 100, 0), height: 0 }, piece('B12345674', 65.5, 100)];
    expect(layoutText(trozos, VIEWPORT)).toBe('CIF B12345674');
  });

  it('no mezcla el texto vertical del margen con las líneas', () => {
    const margen: TextPiece = { str: 'Registro Mercantil', transform: [0, 10, -10, 0, 20, 700], width: 90, height: 10 };
    expect(layoutText([margen, piece('FACTURA: F-1', 50, 100), piece('CIF B12345674', 50, 120)], VIEWPORT))
      .toBe('FACTURA: F-1\nCIF B12345674\nRegistro Mercantil');
  });

  it('una página sin texto da una cadena vacía', () => {
    expect(layoutText([], VIEWPORT)).toBe('');
    expect(layoutText([piece('  ', 50, 100)], VIEWPORT)).toBe('');
  });
});

/** De los bytes de un PDF al texto de cada hoja, por el mismo camino que la app. */
const readPdf = async (bytes: Uint8Array): Promise<string[]> => {
  const doc = await pdfjs.getDocument({ data: bytes, verbosity: 0 }).promise;
  const texts: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    texts.push(layoutText(content.items as TextPiece[], page.getViewport({ scale: 1 }).transform));
  }
  return texts;
};

describe('dos facturas seguidas de la misma empresa en un PDF digital', () => {
  // El número va suelto en su columna y las columnas se escriben en desorden.
  const factura = (numero: string): [number, string][][] => [
    [[50, 'Distribuciones Norte SA']],
    [[420, '1/1'], [200, 'CLIENTE UNO SL'], [130, '04/09/2026'], [50, numero]],
    [[50, 'CIF B12345674']]
  ];

  it.each([0, 90])('no acaban en el mismo documento (página con /Rotate %i)', async rotate => {
    const pdf = await PDFDocument.create();
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    for (const lineas of [factura('262000663'), factura('262000664')]) {
      const page = pdf.addPage(rotate ? [842, 595] : [595, 842]);
      page.setRotation(degrees(rotate));
      lineas.forEach((linea, i) => linea.forEach(([x, texto]) => page.drawText(texto, rotate
        // Escrito tumbado, para que con el giro de la página se vea derecho.
        ? { x: 60 + i * 24, y: x, size: 11, font, rotate: degrees(90) }
        : { x, y: 780 - i * 24, size: 11, font })));
    }

    const texts = await readPdf(await pdf.save());
    expect(texts[0]).toBe('Distribuciones Norte SA\n262000663 04/09/2026 CLIENTE UNO SL 1/1\nCIF B12345674');
    expect(groupByContinuation(texts.map((text, index) => ({ index, text }))).map(g => g.indices)).toEqual([[0], [1]]);
  });
});
