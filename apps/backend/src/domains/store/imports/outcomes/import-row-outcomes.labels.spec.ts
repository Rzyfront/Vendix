import { IMPORT_APPLY_INTERRUPTED } from '../apply/import-apply.types';
import { IMPORT_FIXABLE_CODES, importNotLoadedText, importOutcomeReasonText, importRowFixText, importRowIssueText, importStockReasonText } from './import-row-outcomes.labels';
import { SAYS_WHAT_TO_DO } from './import-row-reason';

/**
 * Como dueño de una tienda, quiero leer por qué no se cargó cada fila, para
 * corregirla sin pedir ayuda (u5-04a).
 */
describe('motivos de una fila (u5-04a)', () => {
  const GENERIC = 'La fila tenía un error y no se cargó.';

  it.each(['price_invalid', 'invalid_price', 'invalid_type', 'invalid_row', 'barcode_in_use', 'tax_id_other_supplier', 'tax_id_repeated_in_file', 'IMPORT_ROW_INTERRUPTED', 'required', 'email_in_use', 'not_found'])(
    '%s tiene texto propio, no el genérico',
    (code) => {
      const text = importOutcomeReasonText('error', code);
      expect(text).toEqual(expect.any(String));
      expect(text).not.toBe(GENERIC);
      expect(text).not.toContain(code);
    },
  );

  it.each(IMPORT_FIXABLE_CODES)('%s dice qué hacer, y no solo qué pasó (u5-54)', (code) => {
    const says = importRowFixText(code) !== '' || SAYS_WHAT_TO_DO.test(importRowIssueText(code)!);
    expect(says).toBe(true);
    expect(importNotLoadedText('error', code)).toContain(importRowFixText(code));
  });

  it('un precio negativo es un número: el motivo dice desde cuánto vale', () => {
    expect(importOutcomeReasonText('error', 'invalid_price')).toContain('mayor o igual a 0');
  });

  it('un registro interrumpido dice lo mismo que su fila', () => {
    expect(importOutcomeReasonText('error', 'IMPORT_ROW_INTERRUPTED')).toBe(IMPORT_APPLY_INTERRUPTED.message);
  });

  it('un código sin texto: el genérico en pantalla y nada en la descarga, nunca el código', () => {
    expect(importOutcomeReasonText('error', 'algo_raro')).toBe(GENERIC);
    expect(importRowIssueText('algo_raro')).toBeNull();
    expect(importRowIssueText(undefined)).toBeNull();
  });

  it.each(['separate_key_in_use', 'separate_key_required', 'variant_not_allowed', 'lodging_product', 'record_busy', 'page_time_exhausted', 'legal_person_needs_nit', 'missing_legal_name', 'missing_city', 'invalid_municipality', 'document_repeated_in_file', 'sku_repeated_in_file'])(
    'un repetido que no se pudo cambiar (%s) dice por qué',
    (code) => {
      expect(importOutcomeReasonText('error', code)).not.toBe(GENERIC);
      expect(importRowIssueText(code)).toEqual(expect.any(String));
    },
  );

  it('lo que cambió después de la vista previa, y lo que ya estaba igual, tienen su motivo', () => {
    expect(importOutcomeReasonText('existing', 'changed_since_preview')).toContain('después de la vista previa');
    expect(importOutcomeReasonText('existing', 'nothing_to_change')).toContain('lo mismo');
  });

  it('existencia de un producto que ya estaba: dice cómo dejar la cantidad del archivo (O2)', () => {
    for (const text of [importStockReasonText('stock_of_existing'), importOutcomeReasonText('existing', 'stock_of_existing')]) {
      expect(text).toContain('elige «Conteo» en Revisar');
      expect(text).not.toContain('Carga con plantilla');
    }
  });

  it('un insumo o un producto de uso interno, y una dirección a medias, dicen qué pasa de verdad (u6-23)', () => {
    expect(importOutcomeReasonText('error', 'sale_not_allowed')).toBe('Un insumo no lleva precio de venta ni oferta, y un producto de uso interno no lleva oferta.');
    expect(importOutcomeReasonText('error', 'incomplete_address')).toBe('Falta la dirección o la ciudad.');
  });

  it('una página dejada por fuera y un XML ya registrado no se confunden con una fila excluida (u6-23)', () => {
    expect(importOutcomeReasonText('excluded', 'page_excluded')).toBe('Dejaste esta página por fuera.');
    expect(importOutcomeReasonText('excluded', 'received_document_registered')).toBe('Quedó registrado en Documentos recibidos.');
  });

  it('sin inventario: la falta de tiempo, el corte y el producto ocupado dicen cada uno lo suyo (u6-33)', () => {
    expect(importStockReasonText('stock_no_time')).toMatch(/^No alcanzó el tiempo para cargar su cantidad\..*Inventario → Ajustes/);
    expect(importStockReasonText('IMPORT_ROW_INTERRUPTED')).toBe('La carga se interrumpió antes de registrar su cantidad.');
    // Lo guardado antes de u6-33 se lee igual.
    expect(importStockReasonText('stock_busy')).toBe('Otra operación estaba usando el producto en ese momento.');
  });

  it('un conteo que encontró movimientos dice que hay que volver a contar (u5-40)', () => {
    expect(importStockReasonText('stock_moved')).toMatch(/^Hubo movimientos de este producto.*Vuelve a contarlo/);
  });
});
