/**
 * Recompone las líneas de una página a partir de los trozos de texto sueltos que
 * entrega pdf.js.
 *
 * pdf.js los da en el orden en que el programa que generó el PDF los fue
 * escribiendo, que no tiene por qué ser el de lectura, y sin saltos de línea.
 * Pegarlos todos seguidos rompía las reglas que miran la línea: la cabecera
 * «<Nº> <FECHA> <CLIENTE> <PÁG>» no se reconocía y dos facturas seguidas de la
 * misma empresa acababan en un solo PDF. Aquí se ordenan por su posición en la
 * hoja, que es lo que ve quien la lee.
 */

/** Los campos que se usan de un `TextItem` de pdf.js. */
export interface TextPiece {
  str: string;
  /** Matriz [a, b, c, d, e, f]: (a, b) da la dirección del texto y (e, f), dónde empieza. */
  transform: number[];
  width: number;
  height: number;
}

/** Dos trozos están en la misma línea si su base difiere menos que esto (puntos). */
const LINE_TOLERANCE = 3;

/** Hueco, en proporción al cuerpo de letra, a partir del cual hay un espacio. */
const SPACE_GAP = 0.15;

interface Placed {
  str: string;
  /** Posición a lo largo de la línea y perpendicular a ella. */
  along: number;
  across: number;
  width: number;
  height: number;
}

const joinLine = (line: Placed[]): string => {
  let text = '';
  let end = 0;
  let spaced = false;
  for (const piece of [...line].sort((a, b) => a.along - b.along)) {
    // pdf.js entrega algunos espacios como trozos aparte, a veces sin anchura.
    if (!piece.str.trim()) { spaced = true; continue; }
    // Los trozos que se tocan son una misma palabra partida: separarlos dejaría
    // «F-2026- 0042», que ya no se lee como un número de factura.
    const touching = Math.abs(piece.along - end) <= piece.height * SPACE_GAP;
    text += text && (spaced || !touching) ? ` ${piece.str}` : piece.str;
    end = piece.along + piece.width;
    spaced = false;
  }
  return text.replace(/\s+/g, ' ').trim();
};

const joinLines = (pieces: Placed[]): string => {
  const lines: Placed[][] = [];
  for (const piece of [...pieces].sort((a, b) => a.across - b.across)) {
    const open = lines[lines.length - 1];
    if (open && piece.across - open[0].across <= LINE_TOLERANCE) open.push(piece);
    else lines.push([piece]);
  }
  return lines.map(joinLine).filter(Boolean).join('\n');
};

/**
 * `viewportTransform` es la matriz del viewport de la página a escala 1: lleva
 * el texto a la posición en que se ve, incluido el giro /Rotate de los escaneos
 * apaisados.
 */
export const layoutText = (pieces: TextPiece[], viewportTransform: number[]): string => {
  const [va, vb, vc, vd, ve, vf] = viewportTransform;
  const scale = Math.hypot(va, vb);

  // El texto vertical de los márgenes (el registro mercantil, por ejemplo) se
  // compone aparte: por posición caería en medio de las líneas normales.
  const byDirection = new Map<number, Placed[]>();
  for (const { str, transform: [a, b, , , e, f], width, height } of pieces) {
    const quarter = (Math.round(Math.atan2(vb * a + vd * b, va * a + vc * b) / (Math.PI / 2)) + 4) % 4;
    const x = va * e + vc * f + ve;
    const y = vb * e + vd * f + vf;
    const [along, across] = [[x, y], [y, -x], [-x, -y], [-y, x]][quarter];
    const group = byDirection.get(quarter) ?? [];
    group.push({ str, along, across, width: width * scale, height: height * scale });
    byDirection.set(quarter, group);
  }

  // Primero la dirección con más texto, que es la del documento.
  const size = (group: Placed[]) => group.reduce((sum, p) => sum + p.str.trim().length, 0);
  return [...byDirection.values()]
    .sort((a, b) => size(b) - size(a))
    .map(joinLines)
    .filter(Boolean)
    .join('\n');
};
