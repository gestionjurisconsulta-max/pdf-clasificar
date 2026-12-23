import type { Company, DocumentType } from '../types';
import { detectDocumentType } from './documentTypeService';
import { readHeaderDoc } from './headerDocService';
import { DEFAULT_INVOICE_REGEX, extractInvoiceNumber } from './invoiceNumberService';
import { findMatchingCompany, type MatchResult } from './matchingService';

export interface Classification extends MatchResult {
  /** Número de factura o de albarán, o '' si ninguna hoja lo trae. */
  number: string;
  docType: DocumentType;
  /** Por qué se ha decidido ese tipo, para el log de auditoría. */
  typeReason: string;
}

/**
 * Empresa, número y tipo de un documento, a partir del texto de TODAS sus hojas.
 *
 * Mirar sólo la primera dejaba en «Pendiente de asignar» las facturas que
 * imprimen el CIF de la empresa en la última. La empresa se busca en el conjunto:
 * si dos hojas apuntan a empresas distintas queda como ambiguo, que es mejor que
 * quedarse con el primero. El número y el tipo son los de la primera hoja que
 * los diga.
 */
export const classifyDocument = (
  texts: string[],
  companies: Company[],
  cifMappings: Record<string, string> = {},
  invoicePattern: string = DEFAULT_INVOICE_REGEX
): Classification => {
  // Si la palabra clave no da número, sirve el de la línea de cabecera: es el
  // mismo que ya ha decidido dónde cortar, y sin él estos documentos se
  // guardaban todos como "S-N".
  const number = texts
    .map(text => extractInvoiceNumber(text, invoicePattern) || readHeaderDoc(text).number)
    .find(Boolean) ?? '';

  const types = texts.map(detectDocumentType);
  const type = types.find(t => t.docType !== 'desconocido') ?? types[0];

  return {
    ...findMatchingCompany(texts.join('\n'), companies, cifMappings),
    number,
    docType: type?.docType ?? 'desconocido',
    typeReason: type?.reason ?? 'el documento no tiene hojas'
  };
};
