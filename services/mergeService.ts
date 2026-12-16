import { PDFDocument, PDFPage, degrees } from 'pdf-lib';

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
