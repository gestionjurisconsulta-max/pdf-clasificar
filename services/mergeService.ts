import { EncryptedPDFError, PDFDocument, PDFPage, degrees } from 'pdf-lib';
import type { PDFDocumentProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';

export interface PageSelection {
  /** Posición en `sources` del PDF del que sale la página. */
  source: number;
  /** Índice 0-based de la página dentro de ese PDF. */
  index: number;
  /** Grados en sentido horario: 0, 90, 180 o 270. */
  rotation: number;
}

// El PDF de origen se parsea una sola vez y se reutiliza para todas las
// facturas: hacerlo dentro del bucle convertía la exportación en O(n²) y con
// unos cientos de bloques tardaba minutos.
export const loadSourcePdf = async (originalPdfBuffer: ArrayBuffer): Promise<PDFDocument> => {
  return await PDFDocument.load(originalPdfBuffer);
};

/**
 * pdf-lib no sabe leer un PDF cifrado, aunque se abra sin contraseña.
 *
 * Se mira también el mensaje porque `instanceof` no basta: pdf-lib está
 * compilado a ES5, y ahí una subclase de Error devuelve un Error a secas.
 */
export const isEncryptedPdfError = (err: unknown): boolean =>
  err instanceof EncryptedPDFError
  || (err instanceof Error && /PDFDocument\.load` is encrypted/.test(err.message));

/** El aviso cuando no se ha podido sacar la copia. */
export const UNLOCK_FAILED = 'está protegido y no se ha podido quitar la protección. Ábrelo, imprímelo como PDF y sube esa copia.';

/**
 * Copia sin cifrar de un PDF que pdf.js ya tiene abierto.
 *
 * Hay proveedores que mandan sus facturas cifradas para que nadie las
 * modifique, aunque se abren sin contraseña. pdf.js las descifra para
 * mostrarlas; pdf-lib, que es quien trocea, las rechaza. Así que se le pide a
 * pdf.js que vuelva a escribir el PDF.
 *
 * pdf.js conserva el cifrado cuando todas las hojas salen de un mismo PDF, y lo
 * quita cuando mezcla varios. Por eso se le añade al final una hoja en blanco
 * de otro documento, que luego se deja fuera. Si una versión futura de pdf.js lo
 * hiciera de otra manera, lo avisa el test de mergeService.
 */
export const unlockedCopy = async (view: PDFDocumentProxy): Promise<PDFDocument> => {
  const blank = await PDFDocument.create();
  blank.addPage();
  const bytes = await view.extractPages([{ document: null }, { document: await blank.save() }]);
  // Si no puede, pdf.js devuelve null en vez de lanzar un error.
  if (!bytes) throw new Error(UNLOCK_FAILED);

  const withBlank = await PDFDocument.load(bytes).catch(err => {
    throw isEncryptedPdfError(err) ? new Error(UNLOCK_FAILED) : err;
  });
  if (withBlank.getPageCount() !== view.numPages + 1) throw new Error(UNLOCK_FAILED);

  // Se copian las hojas a otro documento en vez de borrar la blanca:
  // `removePage` de pdf-lib no actualiza la lista que devuelve `getPages`.
  const copy = await PDFDocument.create();
  const pages = await copy.copyPages(withBlank, Array.from({ length: view.numPages }, (_, i) => i));
  pages.forEach(page => copy.addPage(page));
  return copy;
};

/**
 * Extrae las páginas indicadas a un PDF nuevo, en ese orden. Pueden venir de
 * varios PDF de origen: una factura puede llegar repartida en dos ficheros y el
 * usuario unir sus hojas a mano.
 *
 * El tipo precisa `ArrayBuffer` en vez del `Uint8Array` a secas que declara
 * pdf-lib: desde TypeScript 5.7 un array tipado lleva su buffer en el tipo, y
 * el `ArrayBufferLike` que se asume por defecto incluye `SharedArrayBuffer`,
 * que la File System Access API no admite. Escribir el resultado en una carpeta
 * local no compilaba por eso. pdf-lib nunca devuelve memoria compartida, así
 * que esto sólo afina el tipo; no cambia lo que pasa en tiempo de ejecución.
 */
export const createMergedPdf = async (sources: PDFDocument[], pages: PageSelection[]): Promise<Uint8Array<ArrayBuffer>> => {
  const newPdf = await PDFDocument.create();

  // Una sola copia por PDF de origen, y no una por página: `copyPages` sólo
  // comparte las fuentes e imágenes comunes entre las páginas de una misma
  // llamada, y página a página las repetiría en el resultado.
  const copied: PDFPage[] = [];
  for (const source of new Set(pages.map(p => p.source))) {
    const positions = pages.flatMap((p, i) => p.source === source ? [i] : []);
    const copies = await newPdf.copyPages(sources[source], positions.map(i => pages[i].index));
    copies.forEach((copy, k) => { copied[positions[k]] = copy; });
  }

  copied.forEach((copiedPage, i) => {
    const rotation = pages[i].rotation;
    if (rotation) {
      // setRotation reemplaza la rotación original de la página; se suma para
      // no perder la que ya traía el PDF escaneado.
      copiedPage.setRotation(degrees((copiedPage.getRotation().angle + rotation) % 360));
    }
    newPdf.addPage(copiedPage);
  });

  return await newPdf.save() as Uint8Array<ArrayBuffer>;
};
