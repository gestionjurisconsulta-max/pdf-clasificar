
import React, { useState, useEffect, useLayoutEffect, useCallback, useRef } from 'react';
import { parseExcelDatabase } from './services/excelService';
import { pdfPageToImage, extractTextLocally, loadPdfDocument } from './services/pdfService';
import { createMergedPdf, isEncryptedPdfError, loadSourcePdf, unlockedCopy } from './services/mergeService';
import { analyzeInvoicePage } from './services/geminiService';
import { canonicalForm } from './services/matchingService';
import { classifyDocument } from './services/classifyService';
import { sanitizeName, sourceTags } from './services/fileNameService';
import { DEFAULT_CIF_REGEX, DEFAULT_INVOICE_REGEX } from './services/invoiceNumberService';
import { ContinuationGroup, groupByContinuation, groupByContinuationFlags } from './services/continuationService';
import { Company, DocumentType, InvoicePageData, ProcessedInvoice, ProcessingStep, LearningData } from './types';
import JSZip from 'jszip';
import { APP_VERSION } from './constants';

const PENDING_FOLDER = "Pendiente de asignar";

/** Carpeta raíz según el tipo: los albaranes van a su propia rama para que no se
 * mezclen con la facturación. */
const baseFolderFor = (docType: DocumentType): string =>
  docType === 'albaran' ? 'Albaranes' : 'Facturas';

/** Etiqueta de tipo para el nombre del fichero: «Alb» para albaranes, «Fact»
 * para facturas (y para lo no clasificado, que va con las facturas). */
const typeTagFor = (docType: DocumentType): string =>
  docType === 'albaran' ? 'Alb' : 'Fact';

/** Obtiene —creando los tramos que falten— un directorio anidado, p. ej.
 * ['Facturas', 'ACME SL']. */
const getNestedDir = async (
  root: FileSystemDirectoryHandle,
  parts: string[]
): Promise<FileSystemDirectoryHandle> => {
  let dir = root;
  for (const part of parts) {
    dir = await dir.getDirectoryHandle(part, { create: true });
  }
  return dir;
};

// Las miniaturas se guardan como data URL en el estado de React: a escala 1.5 y
// en PNG, un PDF de varios cientos de páginas se comía cientos de MB y tumbaba
// la pestaña. JPEG a escala reducida pesa ~20x menos. El visor de zoom y el
// motor IA renderizan su propia imagen a resolución alta bajo demanda.
const THUMB_SCALE = 0.55;
const THUMB_QUALITY = 0.72;
const ZOOM_SCALE = 2;
const AI_SCALE = 1.5;

// Convierte un cuelgue silencioso en un error visible.
const withTimeout = <T,>(promise: Promise<T>, ms: number, message: string): Promise<T> => {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })
  ]).finally(() => clearTimeout(timer)) as Promise<T>;
};

const errorMessage = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

const PDF_ENGINE_STUCK = "El motor PDF no responde. Suele deberse a que el servidor no sirve el worker de pdf.js con el tipo MIME correcto: abre la app con 'npm run dev' o 'npm run preview'.";

/** Uno de los PDF subidos, abierto con las dos librerías que lo usan. */
interface PdfSource {
  name: string;
  /** Con el nombre, delata que se vuelve a añadir el mismo fichero. */
  size: number;
  /** Para miniaturas, visor y lectura del texto. Se abre una vez y se reutiliza. */
  view: Awaited<ReturnType<typeof loadPdfDocument>>;
  /** Para extraer las hojas al dividir. */
  source: Awaited<ReturnType<typeof loadSourcePdf>>;
}

type PageItem = InvoicePageData & {
  thumb: string;
  /** Identifica la hoja entre TODOS los PDF subidos. No es un número de página. */
  index: number;
  /** Posición de su PDF en `pdfSources`. */
  source: number;
  /** Índice 0-based de la hoja dentro de su PDF: el número que ve el usuario. */
  pageIndex: number;
};

// Revocar el object URL justo después de `click()` aborta la descarga en
// algunos navegadores: se deja un margen y se ancla el <a> al documento, que
// Firefox exige para que el click tenga efecto.
const downloadBlob = (blob: Blob, filename: string) => {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 10000);
};

const App: React.FC = () => {
  const [excelFile, setExcelFile] = useState<File | null>(null);
  const [pdfSources, setPdfSources] = useState<PdfSource[]>([]);
  const [learningFile, setLearningFile] = useState<File | null>(null);
  const [dirHandle, setDirHandle] = useState<FileSystemDirectoryHandle | null>(null);
  const [companies, setCompanies] = useState<Company[]>([]);
  const [learning, setLearning] = useState<LearningData>({
    cifMappings: {},
    patterns: {
      invoiceRegex: DEFAULT_INVOICE_REGEX,
      cifRegex: DEFAULT_CIF_REGEX
    }
  });

  const [step, setStep] = useState<ProcessingStep>(ProcessingStep.IDLE);
  const [pages, setPages] = useState<PageItem[]>([]);
  const [useAI, setUseAI] = useState(false);
  // Une automáticamente las hojas que no son una factura por sí solas.
  // Sólo aplica al motor local: es el único que dispone del texto.
  const [autoContinuation, setAutoContinuation] = useState(true);
  const [logs, setLogs] = useState<string[]>([]);
  const [detailedLogs, setDetailedLogs] = useState<string[]>([]);
  const [progress, setProgress] = useState({ current: 0, total: 0 });
  const [isGeneratingThumbs, setIsGeneratingThumbs] = useState(false);
  const [pdfErrors, setPdfErrors] = useState<string[]>([]);
  const [excelError, setExcelError] = useState<string | null>(null);
  const [processError, setProcessError] = useState<string | null>(null);
  const [wasCancelled, setWasCancelled] = useState(false);
  const [finalZipUrl, setFinalZipUrl] = useState<string | null>(null);
  // Se indexa por nombre de CARPETA (ya saneado), no por `company.name`: dos
  // empresas con el mismo nombre comparten carpeta y deben compartir estado.
  const [companyStatus, setCompanyStatus] = useState<Record<string, boolean>>({});

  // Confirmación de lo que no tiene vuelta atrás. Una hoja eliminada sólo se
  // recupera volviendo a subir el PDF, así que no debe irse de un clic.
  const [confirmacion, setConfirmacion] = useState<{
    titulo: string;
    mensaje: string;
    textoBoton: string;
    accion: () => void;
  } | null>(null);
  const [zoomPage, setZoomPage] = useState<{ image: string; page: PageItem } | null>(null);
  const [isZoomLoading, setIsZoomLoading] = useState(false);
  const [zoomLevel, setZoomLevel] = useState(1);
  // Hueco disponible para la hoja y tamaño real de la imagen. Hacen falta para
  // que el 100% sea "la hoja entera" en vez de un ancho fijo, y para reservar
  // el espacio al derecho cuando la página está girada.
  const zoomViewportRef = useRef<HTMLDivElement | null>(null);
  const [zoomViewport, setZoomViewport] = useState({ w: 0, h: 0 });
  const [zoomNatural, setZoomNatural] = useState({ w: 0, h: 0 });
  const [showSidebar, setShowSidebar] = useState(true);
  const [showLogs, setShowLogs] = useState(true);
  const [showFolders, setShowFolders] = useState(true);

  const stopProcessingRef = useRef(false);
  const stopProcessing = useCallback(() => { stopProcessingRef.current = true; }, []);
  const logsContainerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (logsContainerRef.current) {
      logsContainerRef.current.scrollTop = logsContainerRef.current.scrollHeight;
    }
  }, [logs]);

  // Sin esto, cada proceso deja retenido en memoria el ZIP anterior completo.
  useEffect(() => {
    return () => { if (finalZipUrl) URL.revokeObjectURL(finalZipUrl); };
  }, [finalZipUrl]);

  const addLog = useCallback((msg: string, detail: boolean = false) => {
    const timestamp = new Date().toLocaleTimeString();
    const formatted = `[${timestamp}] ${msg}`;
    if (!detail) { setLogs(prev => [...prev.slice(-200), formatted]); }
    setDetailedLogs(prev => [...prev, formatted]);
  }, []);

  const handleExcelUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setExcelError(null);
    try {
      const db = await parseExcelDatabase(file);
      setCompanies(db);
      setExcelFile(file);
      if (db.length === 0) {
        const msg = "El Excel se ha leído, pero no se ha reconocido ninguna fila con CIF y nombre. Revisa que la primera hoja tenga cabeceras (por ejemplo CIF y Empresa).";
        setExcelError(msg);
        addLog(msg);
      } else {
        addLog(`Base de datos cargada: ${db.length} empresas encontradas.`);
      }
    } catch (err) {
      const msg = `No se ha podido leer el Excel: ${errorMessage(err)}`;
      setExcelError(msg);
      addLog(msg);
    } finally {
      // Permite volver a elegir el mismo fichero tras corregirlo.
      e.target.value = '';
    }
  };

  const handleLearningUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      if (!data || typeof data !== 'object') throw new Error("El fichero no contiene un objeto JSON.");

      const mappings = data.cifMappings;
      if (mappings !== undefined && (typeof mappings !== 'object' || mappings === null || Array.isArray(mappings))) {
        throw new Error("cifMappings debe ser un objeto { CIF: nombre }.");
      }

      // Un regex inválido aquí reventaría después en mitad del proceso.
      const patternKeys = ['invoiceRegex', 'cifRegex'] as const;
      for (const key of patternKeys) {
        const pattern = data.patterns?.[key];
        if (pattern === undefined) continue;
        if (typeof pattern !== 'string') throw new Error(`patterns.${key} debe ser un texto.`);
        try { new RegExp(pattern); }
        catch { throw new Error(`patterns.${key} no es una expresión regular válida.`); }
      }

      setLearning(prev => ({
        cifMappings: { ...prev.cifMappings, ...(mappings || {}) },
        patterns: { ...prev.patterns, ...(data.patterns || {}) }
      }));
      setLearningFile(file);
      addLog(`Memoria de aprendizaje cargada: ${Object.keys(mappings || {}).length} CIF conocidos.`);
    } catch (err) {
      addLog(`Error cargando el archivo JSON: ${errorMessage(err)}`);
    } finally {
      e.target.value = '';
    }
  };

  const downloadLearningData = () => {
    downloadBlob(
      new Blob([JSON.stringify(learning, null, 2)], { type: 'application/json' }),
      'aprendizaje_facturas.json'
    );
  };

  const downloadDetailedLogs = () => {
    downloadBlob(
      new Blob([detailedLogs.join('\n')], { type: 'text/plain' }),
      `log_completo_v${APP_VERSION}.txt`
    );
  };

  // Sirve para la subida inicial y para «Añadir PDF» desde el organizador: lo que
  // entra se suma a lo que haya, sin tocar las hojas ya giradas, unidas o borradas.
  const handlePdfUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    // El selector devuelve los ficheros en un orden que depende del sistema y de
    // cómo se hayan marcado; por nombre, el organizador sale siempre igual.
    let files = Array.from(e.target.files ?? [])
      .sort((a, b) => a.name.localeCompare(b.name, 'es', { numeric: true }));
    // `files` es ya una copia: vaciar el input no la toca.
    e.target.value = '';

    // Repetir un PDF duplicaría sus facturas en la carpeta de la empresa. No se
    // prohíbe, porque es también la forma de recuperar una hoja eliminada.
    const isLoaded = (f: File) => pdfSources.some(p => p.name === f.name && p.size === f.size);
    const repeated = files.filter(isLoaded);
    if (repeated.length > 0 && !window.confirm(
      `Ya está en el organizador:\n\n${repeated.map(f => f.name).join('\n')}\n\nSi lo añades otra vez, sus documentos saldrán duplicados. ¿Añadirlo de todas formas?`
    )) {
      files = files.filter(f => !isLoaded(f));
    }
    if (files.length === 0) return;

    setStep(ProcessingStep.PREVIEW);
    setIsGeneratingThumbs(true);
    setPdfErrors([]);
    setProgress({ current: 0, total: 0 });
    addLog(files.length === 1 ? "Generando miniaturas del PDF..." : `Generando miniaturas de ${files.length} PDF...`);

    // Un PDF que falla se queda fuera con su aviso; los demás siguen adelante.
    const fail = (file: File, msg: string) => {
      addLog(`Error al leer ${file.name}: ${msg}`);
      setPdfErrors(prev => [...prev, `${file.name}: ${msg}`]);
    };

    try {
      // Primero se abren todos, que es rápido, para saber cuántas hojas hay en
      // total antes de empezar con las miniaturas.
      const opened: { file: File; pdf: PdfSource }[] = [];
      for (const file of files) {
        try {
          // Si el worker de pdf.js no se puede cargar (p.ej. un servidor estático
          // que devuelve el .mjs como text/plain), getDocument() no resuelve ni
          // rechaza nunca. Sin este límite la pantalla se quedaría en blanco.
          const view = await withTimeout(loadPdfDocument(file), 60000, PDF_ENGINE_STUCK);
          // Se abre también aquí, y no al dividir, porque pdf-lib rechaza PDF que
          // pdf.js sí muestra (los cifrados): uno solo echaría a perder al final
          // el trabajo hecho con todos los demás.
          const source = await file.arrayBuffer().then(loadSourcePdf)
            // Cifrado, pero se abre sin contraseña: se trabaja con una copia.
            .catch(err => {
              if (!isEncryptedPdfError(err)) throw err;
              return unlockedCopy(view);
            })
            .catch(err => {
              view.loadingTask.destroy().catch(() => {});
              throw err;
            });
          opened.push({ file, pdf: { name: file.name, size: file.size, view, source } });
        } catch (err) {
          const msg = errorMessage(err);
          // pdf.js lanza PasswordException cuando hace falta una contraseña
          // para abrirlo, que la aplicación no pide.
          const needsPassword = err instanceof Error && err.name === 'PasswordException';
          fail(file, needsPassword ? 'pide una contraseña para abrirse. Guarda una copia sin contraseña y sube esa.' : msg);
          // El motor es el mismo para todos: si no responde, tampoco lo hará con
          // los siguientes, y cada uno costaría otro minuto de espera.
          if (msg === PDF_ENGINE_STUCK) break;
        }
      }

      setPdfSources(prev => [...prev, ...opened.map(o => o.pdf)]);
      setProgress({ current: 0, total: opened.reduce((sum, o) => sum + o.pdf.view.numPages, 0) });

      // Las hojas nuevas se van sumando por tandas en vez de reescribir la lista
      // entera: así no se pisa lo que el usuario toque mientras tanto.
      let tanda: PageItem[] = [];
      const flush = () => {
        const nuevas = tanda;
        tanda = [];
        setPages(prev => [...prev, ...nuevas]);
      };

      const firstSource = pdfSources.length;
      const firstIndex = Math.max(-1, ...pages.map(p => p.index)) + 1;
      let added = 0;
      for (const [k, { file, pdf }] of opened.entries()) {
        const count = pdf.view.numPages;
        let loaded = 0;
        try {
          for (let i = 0; i < count; i++) {
            const thumb = await pdfPageToImage(pdf.view, i, {
              scale: THUMB_SCALE,
              mimeType: 'image/jpeg',
              quality: THUMB_QUALITY
            });
            // `isSelected` arranca en false y no sin definir: su casilla lee ese
            // campo, y un input que pasa de undefined a un valor deja de ser no
            // controlado a mitad de vida, que es justo lo que React reprocha.
            tanda.push({ index: firstIndex + added, source: firstSource + k, pageIndex: i, thumb, rotation: 0, manualReference: '', invoiceNumber: '', cif: '', isContinuation: false, isSelected: false });
            added++;
            loaded++;
            if (i % 5 === 0 || i === count - 1) flush();
            setProgress(p => ({ ...p, current: p.current + 1 }));
          }
        } catch (err) {
          flush();
          fail(file, `${errorMessage(err)} (sólo se han cargado ${loaded} de sus ${count} hojas).`);
        }
      }
      addLog(`${added} páginas listas.`);
    } finally {
      setIsGeneratingThumbs(false);
    }
  };

  // Con un solo PDF basta el número de hoja; con varios hay que decir de cuál.
  const severalPdfs = pdfSources.length > 1;
  const pageName = (p: PageItem) =>
    `#${p.pageIndex + 1}${severalPdfs ? ` de ${pdfSources[p.source].name}` : ''}`;

  const enableAI = () => {
    if (useAI) return;
    const confirmed = window.confirm(
      "Al activar el motor AI GEMINI, la imagen de cada página analizada se enviará a los servidores de Google (API Gemini) para su procesamiento.\n\n¿Confirmas que puedes enviar estos documentos a un tercero?"
    );
    if (confirmed) {
      setUseAI(true);
      addLog("Motor cambiado a AI GEMINI. Las páginas se enviarán a Google para su análisis.");
    }
  };

  const rotatePage = (idx: number) => setPages(prev => prev.map(p => p.index === idx ? { ...p, rotation: ((p.rotation || 0) + 90) % 360 } : p));
  const deletePage = (page: PageItem) => {
    setPages(prev => prev.filter(p => p.index !== page.index));
    addLog(`Página ${pageName(page)} eliminada.`);
  };
  const deleteSelectedPages = () => {
    const selectedCount = pages.filter(p => p.isSelected).length;
    if (selectedCount === 0) return;
    setPages(prev => prev.filter(p => !p.isSelected));
    addLog(`${selectedCount} páginas eliminadas.`);
  };

  // Lo que el usuario tiene que confirmar antes de perder hojas. El PDF de
  // origen no se toca, pero el organizador no guarda lo borrado: recuperarlo
  // obliga a volver a subir el fichero y a rehacer las agrupaciones.
  const confirmarEliminarPagina = (page: PageItem, alBorrar?: () => void) => setConfirmacion({
    titulo: `Eliminar la hoja ${pageName(page)}`,
    mensaje: 'No saldrá en ningún PDF al dividir. El fichero original no se toca, '
      + 'pero para recuperarla tendrás que volver a subirlo.',
    textoBoton: 'Eliminar la hoja',
    accion: () => { deletePage(page); alBorrar?.(); },
  });

  const confirmarEliminarSeleccionadas = () => {
    const seleccionadas = pages.filter(p => p.isSelected).length;
    if (seleccionadas === 0) return;
    setConfirmacion({
      titulo: seleccionadas === 1 ? 'Eliminar 1 hoja' : `Eliminar ${seleccionadas} hojas`,
      mensaje: `${seleccionadas === 1 ? 'La hoja seleccionada no saldrá' : 'Las hojas seleccionadas no saldrán'}`
        + ' en ningún PDF al dividir. El fichero original no se toca, pero para '
        + `${seleccionadas === 1 ? 'recuperarla' : 'recuperarlas'} tendrás que volver a subirlo.`,
      textoBoton: seleccionadas === 1 ? 'Eliminar la hoja' : `Eliminar las ${seleccionadas} hojas`,
      accion: deleteSelectedPages,
    });
  };
  const toggleSelect = (idx: number) => setPages(prev => prev.map(p => p.index === idx ? { ...p, isSelected: !p.isSelected } : p));
  const updateManualReference = (idx: number, val: string) => setPages(prev => prev.map(p => p.index === idx ? { ...p, manualReference: val } : p));

  const groupSelected = () => {
    const selected = pages.filter(p => p.isSelected);
    if (selected.length < 2) return;
    const gId = `grupo-${Date.now()}`;
    setPages(prev => prev.map(p => p.isSelected ? { ...p, groupId: gId, isSelected: false } : p));
    addLog(`Vinculadas ${selected.length} páginas.`);
  };

  const ungroupAll = () => setPages(prev => prev.map(p => ({ ...p, groupId: '', manualReference: '' })));

  const selectDirectory = async () => {
    const picker = (window as unknown as { showDirectoryPicker?: () => Promise<FileSystemDirectoryHandle> }).showDirectoryPicker;
    if (!picker) {
      addLog("Este navegador no permite guardar directamente en una carpeta. Se generará un ZIP.");
      return;
    }
    try {
      const handle = await picker();
      setDirHandle(handle);
      addLog(`Carpeta conectada: ${handle.name}`);
    } catch {
      addLog("Guardado directo desactivado.");
    }
  };

  // El visor renderiza su propia imagen a resolución alta: las miniaturas del
  // estado son deliberadamente pequeñas y se verían pixeladas al ampliarlas.
  const openZoom = async (page: PageItem) => {
    setIsZoomLoading(true);
    setZoomLevel(1);
    // Sin esto, la hoja nueva se dibujaría un instante con las medidas de la
    // anterior, hasta que su imagen termine de cargar.
    setZoomNatural({ w: 0, h: 0 });
    try {
      const image = await pdfPageToImage(pdfSources[page.source].view, page.pageIndex, { scale: ZOOM_SCALE, mimeType: 'image/jpeg', quality: 0.9 });
      setZoomPage({ image, page });
    } catch (err) {
      addLog(`No se ha podido ampliar la página ${pageName(page)}: ${errorMessage(err)}`);
    } finally {
      setIsZoomLoading(false);
    }
  };

  const processAndDivide = async () => {
    if (companies.length === 0) return alert("Sube primero el Excel de empresas.");
    if (pdfSources.length === 0) return alert("Sube primero el PDF a clasificar.");
    if (pages.length === 0) return alert("No queda ninguna página que procesar.");

    stopProcessingRef.current = false;
    setStep(ProcessingStep.PROCESSING);
    setProcessError(null);
    setWasCancelled(false);
    setLogs([]);
    setDetailedLogs([]);
    addLog(`--- INICIANDO PROCESO v${APP_VERSION} ---`);

    let cancelled = false;

    try {
      const readText = (p: PageItem) => extractTextLocally(pdfSources[p.source].view, p.pageIndex);
      const renderForAI = (p: PageItem) =>
        pdfPageToImage(pdfSources[p.source].view, p.pageIndex, { scale: AI_SCALE, mimeType: 'image/png' });
      const processedIndices = new Set<number>();
      const batches: PageItem[][] = [];

      // Cada PDF se agrupa por separado y con su propia numeración: la primera
      // hoja de un fichero nunca continúa la última del anterior, aunque no
      // traiga ni número ni CIF.
      const groupEachPdf = (hojas: PageItem[], group: (delPdf: PageItem[]) => ContinuationGroup[]) => {
        let facturas = 0;
        let unidas = 0;
        pdfSources.forEach((pdf, source) => {
          const byPageIndex = new Map(hojas.filter(p => p.source === source).map(p => [p.pageIndex, p]));
          for (const grupo of group([...byPageIndex.values()])) {
            const batch = grupo.indices.map(i => byPageIndex.get(i)!);
            batches.push(batch);
            batch.forEach(p => processedIndices.add(p.index));
            grupo.notes.forEach(n => { addLog(`>>> ${severalPdfs ? `[${pdf.name}] ` : ''}${n}`, true); unidas++; });
            facturas++;
          }
        });
        return { facturas, unidas };
      };

      const uniqueGroups = Array.from(new Set(pages.filter(p => p.groupId).map(p => p.groupId)));
      uniqueGroups.forEach(gid => {
        const group = pages.filter(p => p.groupId === gid).sort((a, b) => a.index - b.index);
        batches.push(group);
        group.forEach(p => processedIndices.add(p.index));
      });

      const uniqueRefs = Array.from(new Set(pages.filter(p => !processedIndices.has(p.index) && p.manualReference?.trim()).map(p => p.manualReference?.trim())));
      uniqueRefs.forEach(ref => {
        const group = pages.filter(p => !processedIndices.has(p.index) && p.manualReference?.trim() === ref).sort((a, b) => a.index - b.index);
        if (group.length) { batches.push(group); group.forEach(p => processedIndices.add(p.index)); }
      });

      // Lo que el usuario no ha agrupado a mano. El texto de estas páginas se
      // lee UNA vez y se reutiliza después para el análisis, así que detectar
      // continuaciones no cuesta ninguna extracción extra.
      const sueltas = pages.filter(p => !processedIndices.has(p.index)).sort((a, b) => a.index - b.index);
      const textCache = new Map<number, string>();
      // En modo IA se cachea el análisis de cada hoja suelta: la pre-pasada lo
      // usa para agrupar continuaciones y el bucle principal lo reutiliza sin
      // volver a llamar a Gemini.
      const aiCache = new Map<number, InvoicePageData>();

      if (!useAI && autoContinuation && sueltas.length > 0) {
        addLog(`Leyendo el texto de ${sueltas.length} páginas para detectar facturas de varias hojas...`);
        setProgress({ current: 0, total: sueltas.length });

        for (let i = 0; i < sueltas.length; i++) {
          if (stopProcessingRef.current) { cancelled = true; break; }
          const page = sueltas[i];
          try {
            textCache.set(page.index, await readText(page));
          } catch (e) {
            addLog(`No se ha podido leer la página ${pageName(page)}: ${errorMessage(e)}`);
          }
          setProgress(p => ({ ...p, current: i + 1 }));
        }
      }

      // Sólo se agrupan automáticamente las páginas cuyo texto se llegó a leer:
      // si se canceló a mitad, o falló la lectura, cada página va por su cuenta
      // en vez de arrastrarla a la factura anterior por error.
      const legibles = sueltas.filter(p => textCache.has(p.index));
      if (legibles.length > 0) {
        const { facturas, unidas } = groupEachPdf(legibles, delPdf => groupByContinuation(
          delPdf.map(p => ({ index: p.pageIndex, text: textCache.get(p.index) ?? '' })),
          learning.patterns.invoiceRegex,
          learning.patterns.cifRegex
        ));

        addLog(unidas > 0
          ? `${unidas} página(s) unidas automáticamente a la factura anterior: ${facturas} facturas a partir de ${legibles.length} hojas.`
          : `Ninguna página parece continuación: ${legibles.length} facturas de una hoja.`);
      }

      // Modo IA: se analiza cada hoja suelta ANTES de armar los bloques para
      // poder agrupar las continuaciones con la bandera `isContinuation` que
      // devuelve Gemini. No cuesta llamadas de más: hoy ya se llamaba una vez por
      // hoja; aquí se llama igual, pero antes, y el bucle principal reutiliza la
      // caché. Como el motor local, sólo se agrupan las hojas que SÍ se pudieron
      // analizar: si falla una o se cancela, va por su cuenta.
      if (useAI && autoContinuation && sueltas.length > 0) {
        addLog(`Analizando ${sueltas.length} páginas con IA para detectar facturas de varias hojas...`);
        setProgress({ current: 0, total: sueltas.length });

        for (let i = 0; i < sueltas.length; i++) {
          if (stopProcessingRef.current) { cancelled = true; break; }
          const page = sueltas[i];
          try {
            aiCache.set(page.index, await analyzeInvoicePage(await renderForAI(page)));
          } catch (e) {
            addLog(`No se ha podido analizar la página ${pageName(page)} con IA: ${errorMessage(e)}`);
          }
          setProgress(p => ({ ...p, current: i + 1 }));
        }

        const analizadas = sueltas.filter(p => aiCache.has(p.index));
        if (analizadas.length > 0) {
          const { facturas, unidas } = groupEachPdf(analizadas, delPdf => groupByContinuationFlags(
            delPdf.map(p => ({ index: p.pageIndex, isContinuation: aiCache.get(p.index)!.isContinuation }))
          ));

          addLog(unidas > 0
            ? `${unidas} página(s) unidas automáticamente a la factura anterior (IA): ${facturas} facturas a partir de ${analizadas.length} hojas.`
            : `Ninguna página parece continuación (IA): ${analizadas.length} facturas de una hoja.`);
        }
      }

      // El resto (detección desactivada, o páginas que no se pudieron analizar)
      // mantiene el comportamiento de una factura por página.
      pages.filter(p => !processedIndices.has(p.index)).forEach(p => { batches.push([p]); processedIndices.add(p.index); });

      batches.sort((a, b) => a[0].index - b[0].index);

      setProgress({ current: 0, total: batches.length });
      const results: ProcessedInvoice[] = [];
      const status: Record<string, boolean> = {};
      companies.forEach(c => status[sanitizeName(c.name)] = false);

      try {
        new RegExp(learning.patterns.invoiceRegex, 'i');
      } catch {
        addLog("El patrón de número de factura no es válido; se usará S-N para todas las facturas.");
      }

      for (let i = 0; i < batches.length; i++) {
        if (stopProcessingRef.current) { cancelled = true; break; }
        const batch = batches[i];
        const firstPage = batch[0];
        let matchedCompany: Company | null = null;
        let invoiceNumber = "";
        let docType: DocumentType = "desconocido";
        let matchInfo = "BUSCANDO...";
        let ambiguousInfo = "";

        // Log inicial temporal. Un bloque puede ser ya varias hojas.
        const hojas = `${batch.length > 1 ? 'Págs' : 'Pág'}: ${batch.every(p => p.source === firstPage.source)
          ? batch.map(p => p.pageIndex + 1).join('+') + (severalPdfs ? ` de ${pdfSources[firstPage.source].name}` : '')
          : batch.map(pageName).join(' + ')}`;
        addLog(`Analizando Bloque ${i + 1}/${batches.length} (${hojas})... ${matchInfo}`);

        try {
          if (useAI) {
            // Si la pre-pasada ya analizó esta hoja (el caso normal de las hojas
            // sueltas), se reutiliza; sólo se llama a Gemini para las que no
            // pasaron por ella (p. ej. un grupo manual). Se renderiza una imagen
            // dedicada en vez de la miniatura, que es pequeña y perdería nitidez.
            let aiData = aiCache.get(firstPage.index);
            if (!aiData) {
              aiData = await analyzeInvoicePage(await renderForAI(firstPage));
            }
            matchedCompany = companies.find(c => canonicalForm(c.cif) === canonicalForm(aiData.cif)) || null;
            invoiceNumber = aiData.invoiceNumber;
            addLog(`>>> AI Detectó CIF: ${aiData.cif} | Factura: ${aiData.invoiceNumber}`, true);
          } else {
            const texts: string[] = [];
            for (const page of batch) {
              // Si ya se leyó al detectar continuaciones, no se vuelve a extraer. Si
              // una hoja no se puede leer, las demás aún pueden decir la empresa.
              const text = textCache.get(page.index) ?? await readText(page).catch(e => {
                addLog(`No se ha podido leer la página ${pageName(page)}: ${errorMessage(e)}`);
                return '';
              });
              texts.push(text);
              addLog(`TEXTO EXTRAÍDO PÁG ${pageName(page)}:`, true);
              addLog(text.substring(0, 500) + "...", true);
            }

            const { company, ambiguous, candidates, number, docType: tipo, typeReason } =
              classifyDocument(texts, companies, learning.cifMappings, learning.patterns.invoiceRegex);
            if (ambiguous) {
              ambiguousInfo = `AMBIGUO: ${candidates.map(c => c.name).join(' / ')}`;
              addLog(`>>> AMBIGUO: coinciden varias empresas (${candidates.map(c => c.name).join(', ')}). Se deja como pendiente.`, true);
            } else if (company) {
              addLog(`>>> MATCH ENCONTRADO: ${company.name} (CIF: ${company.cif})`, true);
            }
            matchedCompany = company;
            invoiceNumber = number;

            // El tipo decide a qué rama va el PDF: Facturas/ o Albaranes/.
            docType = tipo;
            addLog(`>>> TIPO: ${docType} (${typeReason})`, true);
          }
        } catch (e) { addLog(`Error en análisis: ${errorMessage(e)}`); }

        const companyName = matchedCompany ? matchedCompany.name : PENDING_FOLDER;
        const finalInvNum = firstPage.manualReference?.trim() || invoiceNumber || "S-N";

        // Actualizar el log principal con el resultado. La ambigüedad se
        // distingue del "no hay nada": no es lo mismo revisar una factura sin
        // CIF que una con dos empresas conocidas compitiendo.
        matchInfo = matchedCompany
          ? `MATCH ENCONTRADO: ${matchedCompany.name} (CIF: ${matchedCompany.cif})`
          : ambiguousInfo
            ? `${ambiguousInfo} (Pendiente)`
            : "SIN COINCIDENCIA (Pendiente)";
        setLogs(prev => {
          const last = prev[prev.length - 1];
          if (last && last.includes(`Bloque ${i + 1}/`)) {
            const updated = last.replace("BUSCANDO...", matchInfo);
            return [...prev.slice(0, -1), updated];
          }
          return prev;
        });

        status[sanitizeName(companyName)] = true;
        results.push({
          invoiceNumber: finalInvNum,
          companyName,
          cif: matchedCompany?.cif || "",
          docType,
          pages: batch.map(p => ({ source: p.source, index: p.pageIndex, rotation: p.rotation || 0 }))
        });
        setProgress(p => ({ ...p, current: i + 1 }));
      }

      setCompanyStatus(status);
      setWasCancelled(cancelled);
      if (cancelled) {
        addLog(`PROCESO DETENIDO POR EL USUARIO: sólo se exportarán los ${results.length} de ${batches.length} bloques ya analizados.`);
      }
      addLog("Guardando archivos finales...");

      const zip = dirHandle ? null : new JSZip();

      // Los PDF de origen se abrieron UNA sola vez, al subirlos.
      const sources = pdfSources.map(p => p.source);
      const tags = sourceTags(pdfSources.map(p => p.name));

      for (const inv of results) {
        const bytes = await createMergedPdf(sources, inv.pages);
        // Los albaranes van a su propia rama; las facturas (y lo no clasificado)
        // a la suya. Dentro, una carpeta por empresa. Las carpetas se crean a
        // demanda: así no quedan carpetas de empresa vacías.
        const base = baseFolderFor(inv.docType);
        const folderName = sanitizeName(inv.companyName);
        const safeInv = sanitizeName(inv.invoiceNumber);
        // Con varios PDF, el número de hoja se repite de uno a otro: el nombre
        // lleva también el fichero de origen.
        const [first] = inv.pages;
        const origin = severalPdfs ? `${tags[first.source]}_` : '';
        const fileName = `PAG_${String(first.index + 1).padStart(3, '0')}_${origin}${typeTagFor(inv.docType)}_${safeInv}.pdf`;

        if (dirHandle) {
          const folder = await getNestedDir(dirHandle, [base, folderName]);
          const file = await folder.getFileHandle(fileName, { create: true });
          const writer = await file.createWritable();
          await writer.write(bytes);
          await writer.close();
        } else {
          zip?.folder(base)?.folder(folderName)?.file(fileName, bytes);
        }
      }

      if (zip) setFinalZipUrl(URL.createObjectURL(await zip.generateAsync({ type: 'blob' })));
      setStep(ProcessingStep.COMPLETED);
      addLog(cancelled ? "--- PROCESO DETENIDO: RESULTADO PARCIAL ---" : "--- PROCESO FINALIZADO CON ÉXITO ---");
    } catch (err) {
      // Sin esto, un fallo al mezclar los PDF o al escribir en la carpeta
      // dejaba la pantalla colgada en "TRABAJANDO..." para siempre.
      const msg = errorMessage(err);
      setProcessError(msg);
      setStep(ProcessingStep.ERROR);
      addLog(`--- PROCESO INTERRUMPIDO POR UN ERROR: ${msg} ---`);
    }
  };

  // Escape cancela: es lo que espera cualquiera delante de un aviso de borrado,
  // y evita que la única salida sea acertarle al botón.
  useEffect(() => {
    if (!confirmacion) return;
    const alPulsar = (e: KeyboardEvent) => { if (e.key === 'Escape') setConfirmacion(null); };
    window.addEventListener('keydown', alPulsar);
    return () => window.removeEventListener('keydown', alPulsar);
  }, [confirmacion]);

  const closeZoom = () => { setZoomPage(null); setZoomLevel(1); };
  const zoomRotation = zoomPage ? (pages.find(p => p.index === zoomPage.page.index)?.rotation ?? 0) : 0;

  // El visor cambia de tamaño al abrirlo, al redimensionar la ventana y al
  // girar el móvil; sin medirlo, el "ajustar a la ventana" se quedaría con el
  // tamaño que hubiera en el primer render. Se mide con getBoundingClientRect y
  // no con un ResizeObserver: aquí el visor ocupa la pantalla entera, así que
  // basta con escuchar el redimensionado de la ventana.
  useLayoutEffect(() => {
    if (!zoomPage) return;
    const medir = () => {
      const node = zoomViewportRef.current;
      if (!node) return;
      const { width, height } = node.getBoundingClientRect();
      // El padding del propio visor no es hueco para la hoja.
      const estilo = getComputedStyle(node);
      const horizontal = parseFloat(estilo.paddingLeft) + parseFloat(estilo.paddingRight);
      const vertical = parseFloat(estilo.paddingTop) + parseFloat(estilo.paddingBottom);
      setZoomViewport({ w: Math.max(0, width - horizontal), h: Math.max(0, height - vertical) });
    };
    medir();
    window.addEventListener('resize', medir);
    return () => window.removeEventListener('resize', medir);
  }, [zoomPage]);

  // El tamaño real de la hoja se mide aparte y no con el `onLoad` de la <img>:
  // la imagen es un data URL y suele estar completa antes de que React enganche
  // el manejador, así que ese evento no llega a dispararse nunca.
  useEffect(() => {
    if (!zoomPage) return;
    const probe = new Image();
    probe.onload = () => setZoomNatural({ w: probe.naturalWidth, h: probe.naturalHeight });
    probe.src = zoomPage.image;
  }, [zoomPage]);

  // Girada 90° o 270°, la hoja ocupa el hueco al revés: lo que era alto pasa a
  // ser ancho. Todo lo de abajo lo tiene en cuenta.
  const zoomIsSideways = zoomRotation % 180 !== 0;

  // Tamaño de la hoja al 100%: el que la deja ENTERA dentro del visor. Antes
  // era un ancho fijo de 800px, así que una A4 medía 1132px de alto, no cabía
  // y la cabecera quedaba fuera de la zona a la que llega el scroll.
  const zoomFit = (() => {
    const { w: natW, h: natH } = zoomNatural;
    const { w: viewW, h: viewH } = zoomViewport;
    if (!natW || !natH || !viewW || !viewH) return { w: 0, h: 0 };
    const availableW = zoomIsSideways ? viewH : viewW;
    const availableH = zoomIsSideways ? viewW : viewH;
    const scale = Math.min(availableW / natW, availableH / natH);
    return { w: natW * scale, h: natH * scale };
  })();

  // El zoom cambia el TAMAÑO REAL de la imagen, no un `transform: scale`: así
  // el contenedor crece con ella y se puede llegar a todos los bordes.
  const zoomImageSize = { w: zoomFit.w * zoomLevel, h: zoomFit.h * zoomLevel };
  const zoomBoxSize = zoomIsSideways
    ? { w: zoomImageSize.h, h: zoomImageSize.w }
    : zoomImageSize;

  return (
    <div className="min-h-screen bg-[#f1f5f9] flex flex-col h-screen overflow-hidden text-slate-900">
      
      {/* CONFIRMACIÓN DE BORRADO. Por encima del visor (z-100) para poder
          confirmar también desde ahí sin cerrarlo antes. */}
      {confirmacion && (
        <div
          className="fixed inset-0 z-[110] bg-slate-950/90 flex items-center justify-center p-4 backdrop-blur-md"
          onClick={() => setConfirmacion(null)}
          role="dialog"
          aria-modal="true"
          aria-labelledby="titulo-confirmacion"
        >
          <div className="bg-white rounded-3xl w-full max-w-md p-8 shadow-2xl flex flex-col gap-6" onClick={e => e.stopPropagation()}>
            <div className="w-14 h-14 bg-red-50 text-red-600 rounded-2xl flex items-center justify-center shrink-0">
              <i className="fas fa-trash-can text-xl"></i>
            </div>
            <div className="space-y-3">
              <h3 id="titulo-confirmacion" className="text-2xl font-semibold tracking-tighter leading-none">{confirmacion.titulo}</h3>
              <p className="text-sm text-slate-500 font-medium leading-relaxed">{confirmacion.mensaje}</p>
            </div>
            <div className="flex flex-col sm:flex-row gap-3">
              {/* El foco empieza en Cancelar: con Intro no se borra nada. */}
              <button
                autoFocus
                onClick={() => setConfirmacion(null)}
                className="flex-1 py-4 bg-slate-100 text-slate-600 rounded-2xl font-semibold text-[12px] uppercase tracking-wide hover:bg-slate-200 transition-all"
              >
                Cancelar
              </button>
              <button
                onClick={() => { confirmacion.accion(); setConfirmacion(null); }}
                className="flex-1 py-4 bg-red-600 text-white rounded-2xl font-semibold text-[12px] uppercase tracking-wide hover:bg-red-700 shadow-lg transition-all"
              >
                {confirmacion.textoBoton}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* VISOR ZOOM - RESPONSIVO */}
      {zoomPage && (
        <div className="fixed inset-0 z-[100] bg-slate-950/90 flex items-center justify-center p-2 md:p-6 backdrop-blur-md" onClick={closeZoom}>
          <div className="bg-white rounded-3xl flex flex-col md:flex-row w-full max-w-7xl h-full md:h-[94vh] overflow-hidden shadow-2xl" onClick={e => e.stopPropagation()}>
            <div className="flex-1 bg-slate-200 relative flex flex-col overflow-hidden">
              <div className="bg-white/90 border-b p-3 flex justify-between items-center z-10 shrink-0">
                <span className="text-[12px] font-semibold uppercase tracking-wide text-slate-500">Hoja Original</span>
                <div className="flex items-center gap-2 bg-white p-1 rounded-xl border">
                  <button onClick={() => setZoomLevel(prev => Math.max(0.5, prev - 0.25))} className="w-9 h-9 hover:bg-slate-50 rounded-lg transition-all"><i className="fas fa-minus text-xs"></i></button>
                  <div className="px-2 font-semibold text-[12px] text-slate-500">{Math.round(zoomLevel * 100)}%</div>
                  <button onClick={() => setZoomLevel(prev => Math.min(4, prev + 0.25))} className="w-9 h-9 hover:bg-slate-50 rounded-lg transition-all"><i className="fas fa-plus text-xs"></i></button>
                </div>
              </div>
              {/* El contenedor con scroll NO centra: un hijo centrado que
                  desborda deja su mitad de arriba fuera del alcance del scroll
                  (scrollTop no puede ser negativo). Centra el envoltorio, que
                  crece con la hoja y nunca es menor que el visor. */}
              <div ref={zoomViewportRef} className="flex-1 overflow-auto custom-scrollbar-pro bg-[#94a3b8] p-4">
                <div className="min-w-full min-h-full w-max h-max flex items-center justify-center">
                  <div
                    className="relative shadow-2xl bg-white shrink-0"
                    style={{ width: zoomBoxSize.w || undefined, height: zoomBoxSize.h || undefined }}
                  >
                    <img
                      src={zoomPage.image}
                      className="absolute left-1/2 top-1/2 max-w-none transition-transform duration-300"
                      style={{
                        width: zoomImageSize.w || undefined,
                        height: zoomImageSize.h || undefined,
                        transform: `translate(-50%, -50%) rotate(${zoomRotation}deg)`
                      }}
                      alt={`Página ${pageName(zoomPage.page)}`}
                    />
                  </div>
                </div>
              </div>
            </div>
            <div className="w-full md:w-[320px] p-6 bg-white border-l flex flex-col gap-6 shrink-0 overflow-y-auto">
              <div className="flex justify-between items-start">
                <div className="min-w-0">
                  <h3 className="text-xl font-semibold tracking-tighter">Página {zoomPage.page.pageIndex + 1}</h3>
                  {severalPdfs && <p className="text-[12px] text-slate-500 font-medium break-words">{pdfSources[zoomPage.page.source].name}</p>}
                </div>
                <button onClick={closeZoom} className="text-slate-300 hover:text-brand-500"><i className="fas fa-times"></i></button>
              </div>
              <div className="space-y-2">
                <label className="text-[12px] font-semibold text-slate-500 uppercase tracking-wide px-1">ID Manual</label>
                <input 
                  type="text" 
                  value={pages.find(p => p.index === zoomPage.page.index)?.manualReference || ''} 
                  onChange={(e) => updateManualReference(zoomPage.page.index, e.target.value)}
                  className="w-full p-4 bg-slate-50 border-2 border-slate-100 rounded-2xl font-bold focus:border-brand-500 outline-none text-base"
                />
              </div>
              <button onClick={() => rotatePage(zoomPage.page.index)} className="w-full py-4 bg-slate-100 rounded-2xl font-semibold text-[12px] uppercase hover:bg-brand-50 hover:text-brand-600 transition-all flex items-center justify-center gap-3">
                <i className="fas fa-redo"></i> Rotar 90°
              </button>
              <button onClick={() => confirmarEliminarPagina(zoomPage.page, closeZoom)} className="w-full py-4 bg-red-50 border border-red-200 text-red-600 rounded-2xl font-semibold text-[12px] uppercase hover:bg-red-600 hover:text-white transition-all flex items-center justify-center gap-3">
                <i className="fas fa-trash-can"></i> Eliminar página
              </button>
              <button onClick={closeZoom} className="w-full py-4 bg-slate-900 text-white rounded-2xl font-semibold uppercase text-[12px] mt-auto hover:bg-brand-600 shadow-lg">Guardar</button>
            </div>
          </div>
        </div>
      )}

      {/* CABECERA */}
      <header className="bg-white border-b px-6 py-3 flex flex-col sm:flex-row justify-between items-center z-50 shadow-sm shrink-0 gap-3">
        <div className="flex items-center gap-4">
          <div className="w-10 h-10 bg-slate-900 rounded-xl flex items-center justify-center text-white shadow-lg"><i className="fas fa-folder-tree text-xl"></i></div>
          <div>
            <h1 className="text-lg font-semibold tracking-tighter uppercase leading-none">Pdf<span className="text-brand-600">Clasificar</span></h1>
            <p className="text-[12px] text-slate-500 font-semibold uppercase tracking-wide mt-0.5">v{APP_VERSION}</p>
          </div>
        </div>
        <div className="flex gap-2 items-center">
          <label
            title={learningFile ? `Memoria cargada: ${learningFile.name}` : "Cargar un JSON de memoria de aprendizaje"}
            className={`px-4 py-2 rounded-xl text-[12px] font-semibold uppercase transition-all cursor-pointer ${learningFile ? 'bg-green-50 text-green-700 hover:bg-green-100' : 'bg-slate-50 border text-slate-500 hover:bg-white'}`}
          >
            <i className="fas fa-upload mr-2"></i>{learningFile ? 'Memoria OK' : 'Cargar memoria'}
            <input type="file" accept=".json,application/json" onChange={handleLearningUpload} className="hidden" />
          </label>
          <button onClick={downloadLearningData} title="Descargar la memoria actual como JSON" className="px-4 py-2 bg-brand-50 text-brand-600 rounded-xl text-[12px] font-semibold uppercase hover:bg-brand-100 transition-all">Memoria</button>
          <button onClick={() => window.location.reload()} className="px-4 py-2 bg-slate-50 border rounded-xl text-[12px] font-semibold uppercase hover:bg-white transition-all">Empezar de nuevo</button>
        </div>
      </header>

      <div className="flex-1 flex overflow-hidden relative">
        
        <button 
          onClick={() => setShowSidebar(!showSidebar)} 
          className="absolute right-6 top-6 z-[60] w-10 h-10 bg-white border border-slate-200 rounded-xl shadow-xl flex items-center justify-center text-slate-500 hover:text-brand-600 transition-all"
        >
          <i className={`fas ${showSidebar ? 'fa-indent' : 'fa-outdent'}`}></i>
        </button>

        <main className="flex-1 overflow-y-auto p-4 md:p-8 bg-[#f1f5f9] custom-scrollbar">
          
          {step === ProcessingStep.IDLE && (
            <div className="h-full flex flex-col md:flex-row items-center justify-center gap-6 max-w-5xl mx-auto py-10">
              <div className="flex-1 w-full bg-white p-8 rounded-3xl shadow-xl border border-slate-100 text-center transition-all hover:scale-[1.01]">
                <div className="w-16 h-16 bg-brand-50 text-brand-500 rounded-2xl flex items-center justify-center text-2xl mb-6 mx-auto"><i className="fas fa-table-list"></i></div>
                <h3 className="text-xl font-semibold mb-4 uppercase tracking-tighter">1. Empresas</h3>
                <label className="block w-full py-8 border-2 border-dashed border-slate-100 rounded-3xl cursor-pointer hover:bg-brand-50 transition-all">
                  <span className="text-[12px] font-semibold text-slate-500 uppercase">{excelFile ? excelFile.name : "Subir Excel"}</span>
                  <input type="file" accept=".xlsx,.xlsm,.xls,.csv" onChange={handleExcelUpload} className="hidden" />
                </label>
                {excelError ? (
                  <p className="mt-4 text-[12px] font-bold text-red-700 bg-red-50 border border-red-100 rounded-2xl p-4 leading-relaxed text-left">
                    <i className="fas fa-triangle-exclamation mr-2"></i>{excelError}
                  </p>
                ) : companies.length > 0 && (
                  <p className="mt-4 text-[12px] font-semibold text-green-700 uppercase tracking-wide">{companies.length} empresas cargadas</p>
                )}
              </div>
              <div className="flex-1 w-full bg-white p-8 rounded-3xl shadow-xl border border-slate-100 text-center transition-all hover:scale-[1.01]">
                <div className="w-16 h-16 bg-brand-50 text-brand-500 rounded-2xl flex items-center justify-center text-2xl mb-6 mx-auto"><i className="fas fa-file-pdf"></i></div>
                <h3 className="text-xl font-semibold mb-4 uppercase tracking-tighter">2. Documentos</h3>
                <label className="block w-full py-8 border-2 border-dashed border-slate-100 rounded-3xl cursor-pointer bg-white hover:bg-brand-50 transition-all">
                  <span className="text-[12px] font-semibold text-slate-500 uppercase">Subir uno o varios PDF</span>
                  <input type="file" multiple accept="application/pdf" onChange={handlePdfUpload} className="hidden" />
                </label>
              </div>
            </div>
          )}

          {step === ProcessingStep.PREVIEW && (
            <div className="space-y-6 pb-20">
              <div className="flex flex-col md:flex-row justify-between items-center bg-white p-6 rounded-3xl shadow-sm border border-slate-100 gap-4">
                 <div className="flex items-center gap-3">
                    <div className="w-10 h-10 bg-brand-50 text-brand-600 rounded-xl flex items-center justify-center"><i className="fas fa-boxes"></i></div>
                    <h2 className="text-lg font-semibold uppercase tracking-tighter">Organizador de Hojas</h2>
                    <div className="flex flex-wrap gap-2">
                     <button onClick={groupSelected} className="px-6 py-3 bg-brand-600 text-white rounded-xl text-[12px] font-semibold uppercase hover:bg-brand-700 shadow-lg">Unir</button>
                     {pages.some(p => p.isSelected) && (
                       <button onClick={confirmarEliminarSeleccionadas} className="px-5 py-3 bg-red-50 text-red-600 border border-red-200 rounded-xl text-[12px] font-semibold uppercase hover:bg-red-600 hover:text-white transition-all shadow-sm flex items-center gap-2">
                         <i className="fas fa-trash-can"></i> Eliminar ({pages.filter(p => p.isSelected).length})
                       </button>
                     )}
                     <button onClick={ungroupAll} className="px-5 py-3 bg-slate-100 text-slate-500 rounded-xl text-[12px] font-semibold uppercase">Limpiar</button>
                     <label className={`px-5 py-3 bg-brand-50 text-brand-600 rounded-xl text-[12px] font-semibold uppercase transition-all flex items-center gap-2 ${isGeneratingThumbs ? 'opacity-40 pointer-events-none' : 'cursor-pointer hover:bg-brand-100'}`}>
                       <i className="fas fa-file-circle-plus"></i> Añadir PDF
                       <input type="file" multiple accept="application/pdf" disabled={isGeneratingThumbs} onChange={handlePdfUpload} className="hidden" />
                     </label>
                  </div>
                 </div>
              </div>
              {isGeneratingThumbs && (
                <div className="bg-white p-6 rounded-3xl shadow-sm border border-slate-100 space-y-3">
                  <div className="flex justify-between items-center text-[12px] font-semibold uppercase tracking-wide text-slate-500">
                    <span className="flex items-center gap-3"><i className="fas fa-circle-notch fa-spin text-brand-600"></i> Generando miniaturas...</span>
                    <span className="text-slate-500">{progress.current} / {progress.total || '?'}</span>
                  </div>
                  <div className="w-full h-2 bg-slate-100 rounded-full overflow-hidden">
                    <div className="bg-brand-600 h-full rounded-full transition-all duration-300" style={{ width: `${(progress.current / (progress.total || 1)) * 100}%` }}></div>
                  </div>
                </div>
              )}

              {pdfErrors.length > 0 && (
                <div className="bg-red-50 border-2 border-red-100 p-6 rounded-3xl flex items-start gap-4">
                  <i className="fas fa-triangle-exclamation text-red-600 text-lg mt-0.5"></i>
                  <div className="space-y-1">
                    <p className="text-[12px] font-semibold uppercase tracking-wide text-red-600">{pdfErrors.length === 1 ? 'No se pudo leer un PDF' : `No se pudieron leer ${pdfErrors.length} PDF`}</p>
                    {pdfErrors.map((msg, i) => (
                      <p key={i} className="text-[12px] font-bold text-red-700 leading-relaxed">{msg}</p>
                    ))}
                  </div>
                </div>
              )}

              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 2xl:grid-cols-8 gap-4 animate-in fade-in duration-500">
                {pages.map((p, i) => (
                  <React.Fragment key={p.index}>
                    {severalPdfs && pages[i - 1]?.source !== p.source && (
                      <h3 className="col-span-full flex items-center gap-3 pt-2 text-sm font-semibold text-slate-600 min-w-0">
                        <i className="fas fa-file-pdf text-brand-500"></i>
                        <span className="truncate" title={pdfSources[p.source].name}>{pdfSources[p.source].name}</span>
                        <span className="shrink-0 font-medium text-slate-500">{(n => `${n} ${n === 1 ? 'hoja' : 'hojas'}`)(pages.filter(q => q.source === p.source).length)}</span>
                      </h3>
                    )}
                    <div className={`relative group bg-white rounded-3xl shadow-sm border-2 transition-all ${p.groupId ? 'border-brand-500 ring-4 ring-brand-50' : p.isSelected ? 'border-brand-600' : 'border-white hover:border-slate-200'}`}>
                      {/* `?? false` porque el campo es opcional en el tipo: así
                          la casilla nace controlada venga como venga la página. */}
                      <input type="checkbox" checked={p.isSelected ?? false} onChange={() => toggleSelect(p.index)} className="absolute top-3 left-3 z-30 w-6 h-6 accent-brand-600 rounded-full cursor-pointer" />
                      <div className="absolute top-3 right-3 z-30 flex gap-1 opacity-70 group-hover:opacity-100 transition-opacity">
                         <button onClick={(e) => { e.stopPropagation(); confirmarEliminarPagina(p); }} title="Eliminar página" className="w-9 h-9 bg-white text-red-500 hover:bg-red-600 hover:text-white rounded-lg shadow-xl flex items-center justify-center transition-all"><i className="fas fa-trash-can text-xs"></i></button>
                         <button onClick={() => openZoom(p)} disabled={isZoomLoading} title="Ver página a tamaño completo" className="w-9 h-9 bg-white text-brand-600 rounded-lg shadow-xl flex items-center justify-center hover:bg-brand-600 hover:text-white transition-all disabled:opacity-40"><i className={`fas ${isZoomLoading ? 'fa-circle-notch fa-spin' : 'fa-eye'} text-xs`}></i></button>
                         <button onClick={() => rotatePage(p.index)} title="Rotar 90°" className="w-9 h-9 bg-white text-slate-500 rounded-lg shadow-xl flex items-center justify-center hover:text-brand-600 transition-all"><i className="fas fa-rotate text-xs"></i></button>
                      </div>
                      <div className="aspect-[3/4] p-2 bg-slate-50 flex items-center justify-center overflow-hidden rounded-t-3xl cursor-pointer" onClick={() => toggleSelect(p.index)}>
                        <img src={p.thumb} loading="lazy" alt={`Miniatura de la página ${pageName(p)}`} style={{ transform: `rotate(${p.rotation}deg)` }} className="w-full h-full object-contain" />
                      </div>
                      <div className="p-3 border-t border-slate-50 bg-white rounded-b-3xl">
                        <div className="flex justify-between items-center text-[12px] font-semibold uppercase text-slate-500 mb-1">
                           <span>#{p.pageIndex + 1}</span>
                           {p.groupId && <span className="text-brand-600">VINC.</span>}
                        </div>
                        <input 
                          type="text" placeholder="ID..." 
                          value={p.manualReference || ''} 
                          onChange={(e) => updateManualReference(p.index, e.target.value)}
                          className="w-full text-[12px] font-semibold p-2 bg-slate-50 rounded-xl border border-transparent focus:bg-white focus:border-brand-500 outline-none"
                        />
                      </div>
                    </div>
                  </React.Fragment>
                ))}
              </div>
            </div>
          )}

          {(step === ProcessingStep.PROCESSING || step === ProcessingStep.COMPLETED || step === ProcessingStep.ERROR) && (
            <div className="min-h-full flex flex-col gap-6 pb-10 max-w-6xl mx-auto animate-in fade-in duration-700 overflow-y-auto custom-scrollbar-pro">

              {step === ProcessingStep.ERROR && (
                <div className="bg-red-50 border-2 border-red-200 p-6 rounded-3xl flex items-start gap-4 shrink-0">
                  <i className="fas fa-triangle-exclamation text-red-600 text-lg mt-0.5"></i>
                  <div className="space-y-2 flex-1">
                    <p className="text-[12px] font-semibold uppercase tracking-wide text-red-600">El proceso se ha interrumpido</p>
                    <p className="text-[12px] font-bold text-red-700 leading-relaxed">{processError}</p>
                    <p className="text-[12px] font-bold text-red-500 leading-relaxed">No se ha generado el resultado completo. Revisa el log detallado, corrige la causa y vuelve a lanzar la división.</p>
                    <button onClick={() => setStep(ProcessingStep.PREVIEW)} className="mt-2 px-6 py-3 bg-red-600 text-white rounded-xl text-[12px] font-semibold uppercase tracking-wide hover:bg-slate-900 transition-all">
                      Volver al organizador
                    </button>
                  </div>
                </div>
              )}

              {step === ProcessingStep.COMPLETED && wasCancelled && (
                <div className="bg-amber-50 border-2 border-amber-200 p-6 rounded-3xl flex items-start gap-4 shrink-0">
                  <i className="fas fa-circle-pause text-amber-600 text-lg mt-0.5"></i>
                  <div className="space-y-1">
                    <p className="text-[12px] font-semibold uppercase tracking-wide text-amber-700">Resultado parcial</p>
                    <p className="text-[12px] font-bold text-amber-800 leading-relaxed">
                      Detuviste el proceso antes de terminar: sólo se han exportado los {progress.current} de {progress.total} bloques ya analizados. El resto de páginas NO está en el resultado.
                    </p>
                  </div>
                </div>
              )}

              <div className={`w-full bg-[#0f172a] rounded-3xl shadow-xl overflow-hidden border border-slate-800 flex flex-col transition-all duration-700 shrink-0 ${showLogs ? 'h-[500px]' : 'h-16'}`}>
                <div className="px-6 py-4 bg-slate-800/40 border-b border-slate-800 flex justify-between items-center shrink-0 cursor-pointer" onClick={() => setShowLogs(!showLogs)}>
                  <span className="text-[12px] font-semibold text-slate-500 uppercase tracking-wide flex items-center gap-3"><i className={`fas ${showLogs ? 'fa-chevron-down' : 'fa-chevron-right'} ${step === ProcessingStep.ERROR ? 'text-red-500' : 'text-green-500'}`}></i> Registro del proceso · v{APP_VERSION}</span>
                  {showLogs && <button onClick={(e) => { e.stopPropagation(); downloadDetailedLogs(); }} className="text-[12px] bg-slate-700 text-white px-4 py-1 rounded-full uppercase">Log Detallado</button>}
                </div>
                {showLogs && (
                  <div ref={logsContainerRef} className="flex-1 p-6 font-mono text-[12px] overflow-y-auto space-y-2 text-slate-300 custom-scrollbar-pro leading-relaxed">
                    {logs.map((l, i) => (
                      <div key={i} className="flex gap-4 border-b border-slate-800/10 pb-1 hover:bg-slate-800/20 px-2 rounded group transition-all">
                        <span className="text-slate-600 font-bold w-10 shrink-0">[{i+1}]</span>
                        <span className={l.includes('MATCH ENCONTRADO') ? 'text-green-400 font-semibold' : l.includes('SIN COINCIDENCIA') ? 'text-red-400' : ''}>{l}</span>
                      </div>
                    ))}
                  </div>
                )}
                <div className="px-8 py-4 bg-slate-900 border-t border-slate-800 shrink-0">
                   <div className="flex justify-between items-center mb-3 text-[12px] font-semibold uppercase text-white tracking-wide">
                      <span>{step === ProcessingStep.ERROR ? "PROCESO INTERRUMPIDO" : step === ProcessingStep.COMPLETED ? (wasCancelled ? "DETENIDO: RESULTADO PARCIAL" : "PROCESO FINALIZADO") : "TRABAJANDO..."}</span>
                      <span className="text-slate-500">{progress.current} / {progress.total} Documentos</span>
                   </div>
                   <div className="w-full h-3 bg-slate-800 rounded-full overflow-hidden p-0.5 border border-slate-700">
                      <div className="bg-brand-600 h-full rounded-full transition-all duration-500 shadow-[0_0_15px_rgba(79,70,229,0.5)]" style={{ width: `${(progress.current / (progress.total || 1)) * 100}%` }}></div>
                   </div>
                </div>
              </div>

              {step === ProcessingStep.COMPLETED && (
                <div className="w-full flex flex-col lg:flex-row gap-6 shrink-0 pb-10">
                   <div className="flex-[0.4] bg-white p-8 rounded-3xl shadow-xl border border-slate-100 flex flex-col items-center justify-center gap-6 text-center">
                      <div className={`w-16 h-16 rounded-2xl flex items-center justify-center text-3xl shadow-inner ${wasCancelled ? 'bg-amber-50 text-amber-500' : 'bg-green-50 text-green-500'}`}><i className={`fas ${wasCancelled ? 'fa-circle-pause' : 'fa-check-double'}`}></i></div>
                      {finalZipUrl && (
                        <a href={finalZipUrl} download={wasCancelled ? `Facturas_Clasificadas_v${APP_VERSION}_PARCIAL.zip` : `Facturas_Clasificadas_v${APP_VERSION}.zip`} className="px-8 py-4 bg-slate-900 text-white rounded-2xl font-semibold uppercase tracking-wide text-[12px] hover:bg-green-600 transition-all shadow-xl flex items-center gap-4 group">
                          <i className="fas fa-file-zipper text-lg"></i> {wasCancelled ? 'DESCARGAR ZIP PARCIAL' : 'DESCARGAR ZIP FINAL'}
                        </a>
                      )}
                      {dirHandle && !finalZipUrl && (
                        <p className="text-[12px] font-semibold text-green-700 uppercase tracking-wide leading-relaxed">Archivos escritos en la carpeta {dirHandle.name}</p>
                      )}
                      <p className="text-[12px] text-slate-500 leading-loose">El ZIP mantiene la estructura de carpetas por empresa.</p>
                   </div>
                   <div className={`flex-1 bg-white p-8 rounded-3xl shadow-xl border border-slate-100 flex flex-col transition-all duration-500 ${showFolders ? 'max-h-[400px]' : 'h-20'}`}>
                      <h3 className="text-[12px] font-semibold text-slate-600 uppercase tracking-wide text-center mb-6 flex items-center justify-center gap-4 cursor-pointer" onClick={() => setShowFolders(!showFolders)}>
                        <i className={`fas ${showFolders ? 'fa-folder-open' : 'fa-folder'} text-brand-600`}></i> Estado de Carpetas
                      </h3>
                      {showFolders && (
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 overflow-y-auto px-4 custom-scrollbar-pro pb-4">
                           {/* Se agrupa por nombre de carpeta: varias empresas con el
                               mismo nombre comparten una sola carpeta y aquí una sola fila. */}
                           {Array.from(new Set(companies.map(c => sanitizeName(c.name))).add(PENDING_FOLDER)).map(folder => (
                             <div key={folder} className={`p-4 rounded-2xl border-2 flex items-center gap-4 transition-all ${companyStatus[folder] ? 'bg-green-50 border-green-100 text-green-700 shadow-sm' : 'bg-slate-50 border-slate-100 text-slate-300 opacity-40 grayscale'}`}>
                                <i className={`fas ${companyStatus[folder] ? 'fa-folder-check text-green-600' : 'fa-folder-minus'} text-base`}></i>
                                <span className="text-[12px] font-semibold uppercase truncate" title={folder}>{folder}</span>
                             </div>
                           ))}
                        </div>
                      )}
                   </div>
                </div>
              )}
            </div>
          )}
        </main>

        {/* SIDEBAR COMPACTO */}
        <aside className={`${showSidebar ? 'w-[320px] md:w-[380px]' : 'w-0 opacity-0 pointer-events-none'} bg-white border-l flex flex-col shrink-0 z-40 shadow-2xl transition-all duration-500 ease-in-out relative overflow-hidden`}>
          <div className="flex flex-col h-full">
            <div className="flex-1 overflow-y-auto p-6 custom-scrollbar space-y-6">
              <div className="space-y-2">
                <h2 className="text-xl font-semibold tracking-tighter uppercase leading-none">Ajustes del<br/><span className="text-brand-600">Sistema</span></h2>
                <div className="h-1.5 w-10 bg-brand-600 rounded-full"></div>
              </div>

              {/* El Excel sólo se podía subir en la pantalla inicial: quien
                  cargaba antes el PDF se quedaba sin forma de añadirlo. En IDLE ya
                  está la tarjeta central; aquí sólo aparece con el PDF ya cargado,
                  para no duplicar la subida. */}
              {step !== ProcessingStep.IDLE && (
              <div className="space-y-3">
                <h3 className="text-[12px] font-semibold text-slate-500 uppercase tracking-wide px-1">Empresas</h3>
                <label className={`w-full py-4 px-4 border-2 border-dashed rounded-3xl flex items-center gap-3 cursor-pointer transition-all ${companies.length > 0 ? 'bg-green-50 border-green-200 text-green-700' : 'border-slate-100 text-slate-500 hover:bg-slate-50'}`}>
                  <i className={`fas ${companies.length > 0 ? 'fa-check-circle' : 'fa-table-list'} text-base`}></i>
                  <span className="text-[12px] font-semibold uppercase leading-tight">
                    {companies.length > 0 ? `${companies.length} empresas cargadas` : 'Subir Excel de empresas'}
                  </span>
                  <input type="file" accept=".xlsx,.xlsm,.xls,.csv" onChange={handleExcelUpload} className="hidden" />
                </label>
                {excelError && (
                  <p className="text-[12px] font-bold text-red-700 bg-red-50 border border-red-100 rounded-xl p-3 leading-relaxed">
                    <i className="fas fa-triangle-exclamation mr-1"></i>{excelError}
                  </p>
                )}
              </div>
              )}

              <div className="space-y-3">
                <h3 className="text-[12px] font-semibold text-slate-500 uppercase tracking-wide px-1">Motor</h3>
                <div className="grid grid-cols-2 gap-2 bg-slate-100 p-1.5 rounded-2xl">
                  <button onClick={() => setUseAI(false)} className={`py-3 rounded-xl text-[12px] font-semibold uppercase transition-all ${!useAI ? 'bg-white shadow-md text-brand-600' : 'text-slate-500'}`}>OCR LOCAL</button>
                  <button onClick={enableAI} className={`py-3 rounded-xl text-[12px] font-semibold uppercase transition-all ${useAI ? 'bg-white shadow-md text-brand-600' : 'text-slate-500'}`}>AI GEMINI</button>
                </div>
                {useAI && (
                  <p className="text-[12px] font-bold text-amber-600 bg-amber-50 border border-amber-100 rounded-xl p-3 leading-relaxed">
                    <i className="fas fa-triangle-exclamation mr-1"></i>
                    Modo IA activo: la imagen de cada página se envía a la API de Google Gemini para su análisis.
                  </p>
                )}
              </div>

              <div className="space-y-3">
                <h3 className="text-[12px] font-semibold text-slate-500 uppercase tracking-wide px-1">Facturas de varias hojas</h3>
                <button
                  onClick={() => setAutoContinuation(v => !v)}
                  className={`w-full p-4 rounded-2xl border-2 flex items-center gap-3 text-left transition-all ${autoContinuation ? 'bg-green-50 border-green-200 text-green-700' : 'bg-white border-slate-100 text-slate-500'}`}
                >
                  <i className={`fas ${autoContinuation ? 'fa-toggle-on text-green-600' : 'fa-toggle-off'} text-lg`}></i>
                  <span className="text-[12px] font-semibold uppercase leading-tight">
                    {autoContinuation ? 'Unir continuaciones automáticamente' : 'Una factura por hoja'}
                  </span>
                </button>
                <p className="text-[12px] text-slate-500 leading-relaxed px-1">
                  {useAI
                    ? 'Con el motor IA, une a la factura anterior las hojas que Gemini marca como continuación. El log detallado explica cada unión.'
                    : 'Une a la factura anterior las hojas que no traen ni número de factura ni un CIF nuevo. El log detallado explica cada unión.'}
                </p>
              </div>

              <div className="space-y-3">
                <h3 className="text-[12px] font-semibold text-slate-500 uppercase tracking-wide px-1">Carpeta Destino</h3>
                <button onClick={selectDirectory} className={`w-full py-6 border-2 border-dashed rounded-3xl flex flex-col items-center gap-3 transition-all ${dirHandle ? 'bg-green-50 border-green-200 text-green-700' : 'border-slate-100 text-slate-300 hover:bg-slate-50'}`}>
                   <div className={`w-10 h-10 rounded-xl flex items-center justify-center text-lg shadow-lg transition-all ${dirHandle ? 'bg-green-500 text-white' : 'bg-white text-slate-200'}`}>
                     <i className={`fas ${dirHandle ? 'fa-check-circle' : 'fa-folder-plus'}`}></i>
                   </div>
                   <span className="text-[12px] font-semibold uppercase text-center px-4 leading-tight">
                     {dirHandle ? `DESTINO: ${dirHandle.name}` : "Vincular Carpeta Local"}
                   </span>
                </button>
              </div>

              <div className="space-y-3">
                <h3 className="text-[12px] font-semibold text-slate-500 uppercase tracking-wide px-1">Unión Manual</h3>
                <button disabled={step !== ProcessingStep.PREVIEW || isGeneratingThumbs} onClick={groupSelected} className="w-full py-4 bg-white border-2 border-slate-50 rounded-2xl text-[12px] font-semibold uppercase hover:border-brand-500 hover:text-brand-600 transition-all flex items-center justify-center gap-4 disabled:opacity-20 shadow-sm">
                   <i className="fas fa-layer-group"></i> Unir por Referencia
                </button>
                <p className="text-[12px] font-semibold text-slate-500 text-center uppercase tracking-wide px-2">Escribe el mismo ID en las hojas para agrupar</p>
              </div>
            </div>

            {/* PANEL DE BOTÓN COMPACTO */}
            <div className="p-5 border-t bg-slate-50/80 backdrop-blur-sm shrink-0">
              {step === ProcessingStep.PROCESSING && (
                <button onClick={stopProcessing} className="w-full py-3 bg-red-100 text-red-600 rounded-xl font-semibold uppercase text-[12px] hover:bg-red-200 transition-all mb-3 tracking-wide border border-red-200">
                  <i className="fas fa-stop mr-2"></i> Detener
                </button>
              )}
              
              <button 
                onClick={processAndDivide} 
                disabled={step !== ProcessingStep.PREVIEW || isGeneratingThumbs} 
                className="w-full py-4 bg-brand-600 text-white rounded-3xl font-semibold uppercase tracking-[0.2em] text-xs shadow-xl hover:bg-brand-700 hover:scale-[1.02] active:scale-95 transition-all disabled:opacity-20 flex items-center justify-center gap-4 border-b-4 border-brand-800"
              >
                 INICIAR DIVISIÓN <i className="fas fa-bolt text-sm"></i>
              </button>
            </div>
          </div>
        </aside>
      </div>

      <footer className="bg-white border-t px-6 py-3 flex justify-between items-center text-[12px] font-semibold text-slate-500 uppercase tracking-wide shrink-0">
         <div className="flex items-center gap-4">
            <span className="text-slate-500 flex items-center gap-2"><i className="fas fa-circle text-[3px] text-green-500"></i> v{APP_VERSION}</span>
            <span className="hidden md:inline text-slate-200">|</span>
            <span className="hidden md:inline text-slate-500">Las facturas se organizan por empresa en carpetas.</span>
         </div>
         <div className="flex gap-4">
            <span className="bg-slate-50 px-2 py-1 rounded text-slate-500">{companies.length} EMPRESAS</span>
            <span className="bg-brand-50 px-2 py-1 rounded text-brand-600">{pages.length} HOJAS</span>
         </div>
      </footer>

      <style>{`
        .custom-scrollbar::-webkit-scrollbar { width: 4px; height: 4px; }
        .custom-scrollbar::-webkit-scrollbar-thumb { background: rgba(0,0,0,0.1); border-radius: 10px; }
        .custom-scrollbar-pro::-webkit-scrollbar { width: 8px; height: 8px; }
        .custom-scrollbar-pro::-webkit-scrollbar-track { background: #f1f5f9; border-radius: 10px; }
        .custom-scrollbar-pro::-webkit-scrollbar-thumb { background: #cbd5e1; border-radius: 10px; border: 2px solid #f1f5f9; }
        .custom-scrollbar-pro::-webkit-scrollbar-thumb:hover { background: #6366f1; }
      `}</style>
    </div>
  );
};

export default App;
