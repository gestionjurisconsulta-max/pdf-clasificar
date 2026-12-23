import { describe, expect, it } from 'vitest';
import { classifyDocument } from './classifyService';

const companies = [
  { cif: 'B12345674', name: 'Cliente Uno SL' },
  { cif: 'B87654321', name: 'Cliente Dos SL' }
];

describe('classifyDocument', () => {
  it('encuentra la empresa aunque su CIF sólo salga en la última hoja', () => {
    const doc = classifyDocument(['Factura: F-500\nPágina 1 de 2', 'Página 2 de 2\nCIF: B12345674'], companies);
    expect(doc.company?.name).toBe('Cliente Uno SL');
    expect(doc.number).toBe('F-500');
  });

  it('deja como ambiguo un documento cuyas hojas apuntan a empresas distintas', () => {
    const doc = classifyDocument(['Factura: F-500\nCIF B12345674', 'CIF B87654321'], companies);
    expect(doc.company).toBeNull();
    expect(doc.ambiguous).toBe(true);
  });

  it('toma el número y el tipo de la primera hoja que los diga', () => {
    const doc = classifyDocument(['Texto sin título ninguno', 'Albarán: A-9001'], companies);
    expect(doc.number).toBe('A-9001');
    expect(doc.docType).toBe('albaran');
  });

  it('la primera hoja manda sobre las siguientes', () => {
    const doc = classifyDocument(['Factura: F-500', 'Albarán: A-9001'], companies);
    expect(doc.number).toBe('F-500');
    expect(doc.docType).toBe('factura');
  });

  it('sin número ni señales, lo dice en vez de inventarlo', () => {
    const doc = classifyDocument(['lorem ipsum'], companies);
    expect(doc).toMatchObject({ company: null, ambiguous: false, number: '', docType: 'desconocido' });
  });
});
