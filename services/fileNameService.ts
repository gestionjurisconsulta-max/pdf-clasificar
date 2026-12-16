// Sanea nombres de carpeta/archivo: quita caracteres inválidos en Windows/URL
// y recorta puntos/espacios en los extremos (evita nombres como ".", ".." o
// con espacios finales, que Windows trata de forma especial o rechaza).
export const sanitizeName = (name: string): string => {
  const cleaned = name.replace(/[/\\?%*:|"<>]/g, '-').trim().replace(/^\.+|[.\s]+$/g, '');
  return cleaned || 'Sin nombre';
};

/**
 * Una etiqueta por cada PDF subido, para que el nombre de lo que sale de él diga
 * de qué fichero viene: su nombre sin extensión, saneado.
 *
 * Nunca se repiten, ni siquiera cambiando mayúsculas, que Windows no distingue:
 * con dos «factura.pdf» de carpetas distintas, la hoja 1 de uno machacaría en
 * silencio a la hoja 1 del otro.
 */
export const sourceTags = (fileNames: string[]): string[] => {
  const used = new Set<string>();
  return fileNames.map(name => {
    const stem = sanitizeName(name.replace(/\.pdf$/i, ''));
    let tag = stem;
    for (let n = 2; used.has(tag.toLowerCase()); n++) tag = `${stem} (${n})`;
    used.add(tag.toLowerCase());
    return tag;
  });
};
