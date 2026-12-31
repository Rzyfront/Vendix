/**
 * QUI-1536 — como dueño o contador, quiero ver en la factura el código de la
 * orden de la que salió. Una factura directa o una nota no muestran nada.
 */
import { factoryDefinition } from '../../services/__tests__/print-output.harness';
import { PrintLayoutComposerService } from '../../services/print-layout-composer.service';
import { PrintTemplateCompilerService } from '../../services/print-template-compiler.service';
import { mapFiscalDocumentToPrintData } from '../../providers/fiscal-document-print.mapper';
import { buildFiscalInvoicePdfData } from '../../services/fiscal-invoice-pdf-render.service';
import { invoiceOrderReference, invoiceOrderReferenceText, invoiceXmlNote } from '../order-reference';

const order = { order_number: 'ORD2612300001', channel: 'pos' };
const invoice = (over: object = {}): any => ({
  id: 1,
  invoice_type: 'sales_invoice',
  invoice_number: 'FV-1',
  dian_status: 'not_applicable',
  issue_date: new Date('2026-12-30T15:00:00Z'),
  subtotal_amount: 100000,
  total_amount: 100000,
  invoice_items: [],
  invoice_taxes: [],
  notes: 'Gracias',
  ...over,
});

describe('código de la orden en la factura', () => {
  it.each([
    ['ORD2612300001', '#ORD2612300001'],
    ['000123', '#000123'],
    ['#77', '#77'],
    ['9'.repeat(50), `#${'9'.repeat(50)}`],
  ])('orden %s: sale completa', (order_number, code) => {
    expect(invoiceOrderReference(invoice({ order: { order_number, channel: 'pos' } }))).toEqual({
      label: 'Orden POS',
      code,
    });
  });

  it('una orden de otro canal no se llama POS', () => {
    const text = invoiceOrderReferenceText(invoice({ order: { ...order, channel: 'ecommerce' } }));
    expect(text).toBe('Orden: #ORD2612300001');
  });

  it('el documento equivalente POS también lo lleva', () => {
    expect(invoiceOrderReferenceText(invoice({ invoice_type: 'pos_equivalent_document', order }))).toBe(
      'Orden POS: #ORD2612300001',
    );
  });

  it.each([
    ['factura directa', {}],
    ['orden nula', { order: null }],
    ['nota crédito', { invoice_type: 'credit_note', order }],
    ['nota débito', { invoice_type: 'debit_note', order }],
    ['documento soporte', { invoice_type: 'support_document', order }],
  ])('%s: no muestra nada y la nota del XML no cambia', (_name, over) => {
    expect(invoiceOrderReference(invoice(over))).toBeUndefined();
    expect(invoiceXmlNote(invoice(over))).toBe('Gracias');
    expect(invoiceXmlNote(invoice({ ...over, notes: null }))).toBeUndefined();
  });
});

describe('nota del XML', () => {
  it('conserva las notas y agrega el código', () => {
    expect(invoiceXmlNote(invoice({ order }))).toBe('Gracias\nOrden POS: #ORD2612300001');
    expect(invoiceXmlNote(invoice({ order, notes: null }))).toBe('Orden POS: #ORD2612300001');
  });

  it('si pasan de 500 caracteres, van solo las notas', () => {
    const line = '\nOrden POS: #ORD2612300001';
    const fits = 'a'.repeat(500 - line.length);
    expect(invoiceXmlNote(invoice({ order, notes: fits }))).toHaveLength(500);
    expect(invoiceXmlNote(invoice({ order, notes: `${fits}a` }))).toBe(`${fits}a`);
  });
});

describe('impresos', () => {
  const composer = new PrintLayoutComposerService(new PrintTemplateCompilerService());
  const html = (format: string, over: object, definition = factoryDefinition(format as never)): string =>
    composer.compose(definition, mapFiscalDocumentToPrintData(invoice(over), {}));

  it.each(['fiscal_electronic_invoice', 'pos_electronic_invoice'])('%s: sale una vez, antes de los productos', (format) => {
    const out = html(format, { order });
    expect(out.split('Orden POS: #ORD2612300001')).toHaveLength(2);
    expect(out.indexOf('Orden POS: #')).toBeLessThan(out.indexOf('data-section-id="sec_items"'));
  });

  it('factura directa: el impreso queda idéntico', () => {
    const direct = html('fiscal_electronic_invoice', {});
    expect(direct).not.toContain('section-order-reference');
    expect(html('fiscal_electronic_invoice', { order: null })).toBe(direct);
  });

  it('no se repite si la tienda ya puso la variable en una sección', () => {
    const base = factoryDefinition('fiscal_electronic_invoice' as never);
    const definition = {
      ...base,
      sections: base.sections.map((s) =>
        s.type === 'totals_summary' ? { ...s, custom_content: '{{document.order_reference}}' } : s,
      ),
    };
    const out = html('fiscal_electronic_invoice', { order }, definition);
    expect(out).not.toContain('section-order-reference');
    expect(out.split('Orden POS: #ORD2612300001')).toHaveLength(2);
  });

  it('PDF: solo agrega el código y no toca las notas', () => {
    const build = (over: object) => buildFiscalInvoicePdfData(invoice(over), {} as never, {});
    expect(build({ order })).toEqual({ ...build({}), order_reference: 'Orden POS: #ORD2612300001' });
  });
});
