import { PrintFormatDefinition } from '../../../../../../../core/models/print-formats.model';
import { catalogFieldsForSectionType, defaultFieldsForSectionType, mergeSectionFields, preparePosSaleTicketDraft, withoutUnprintedFields } from '../section-field-catalog';

describe('POS print section field catalog', () => {
  const definition = (sections: PrintFormatDefinition['sections'], extra: Partial<PrintFormatDefinition> = {}): PrintFormatDefinition => ({
    paper: { format: 'thermal_80', width_mm: 80, is_roll: true, margin_mm: 0, copies: 1 },
    sections,
    styles: { font_family: 'Courier New', primary_color: '#123456' },
    columns: [{ id: 'col_desc', key: 'description', label: 'Detalle propio', enabled: true, width_percent: 100, align: 'left' }],
    ...extra,
  });

  it('separates Cajero and Vendedor in document_info (same ids and keys as the backend catalog)', () => {
    const fields = catalogFieldsForSectionType('document_info');
    expect(fields).toContain(jasmine.objectContaining({ id: 'f_cashier', key: 'document.cashier_name', label: 'Cajero' }));
    expect(fields).toContain(jasmine.objectContaining({ id: 'f_seller', key: 'document.seller_name', label: 'Vendedor' }));
  });

  it('keeps Vendedor out of the defaults and offers it to templates saved without it', () => {
    expect(defaultFieldsForSectionType('document_info').map((f) => f.id)).not.toContain('f_seller');
    const stored = [{ id: 'f_num', key: 'document.number' }, { id: 'f_cashier', key: 'order.cashier_name' }];
    expect(mergeSectionFields(stored, 'document_info').map((f) => f.id)).toContain('f_seller');
  });

  it('offers the order shipping fields only on the formats that print them, off by default', () => {
    const offered = (format: string) =>
      withoutUnprintedFields(catalogFieldsForSectionType('document_info'), format)
        .map((f) => f.id)
        .filter((id) => id.startsWith('f_shipping_'));
    for (const format of ['pos_sale_ticket', 'pos_electronic_invoice', 'fiscal_electronic_invoice', 'sales_order_invoice']) {
      expect(offered(format)).toEqual(['f_shipping_name', 'f_shipping_address', 'f_shipping_address_line1', 'f_shipping_address_line2', 'f_shipping_city', 'f_shipping_phone']);
    }
    for (const format of ['credit_note', 'kitchen_ticket']) expect(offered(format)).toEqual([]);
    expect(defaultFieldsForSectionType('document_info').some((f) => f.id.startsWith('f_shipping_'))).toBe(false);
  });

  it('exposes the disclaimer in the footer catalog', () => {
    expect(catalogFieldsForSectionType('footer')).toContain(jasmine.objectContaining({
      id: 'f_disclaimer', key: 'document.non_fiscal_disclaimer', label: 'Leyenda No Fiscal',
    }));
  });

  it('adds the enabled centered field to a cloned existing enabled footer and is idempotent', () => {
    const source = definition([{ id: 'sec_footer', type: 'footer', title: 'Pie custom', enabled: true, order: 7,
      custom_content: 'No cambiar', fields: [{ id: 'f_msg', key: 'receipts.receipt_footer', label: 'Mi mensaje', enabled: true, position: 'left' }] }]);
    const first = preparePosSaleTicketDraft(source);
    expect(first.repaired).toBe(true);
    expect(first.definition.sections[0].fields).toEqual([
      jasmine.objectContaining({ id: 'f_msg', label: 'Mi mensaje', position: 'left' }),
      jasmine.objectContaining({ id: 'f_disclaimer', key: 'document.non_fiscal_disclaimer', enabled: true, position: 'center' }),
    ]);
    expect(first.definition.sections[0].custom_content).toBe('No cambiar');
    expect(source.sections[0].fields).toHaveSize(1);
    expect(preparePosSaleTicketDraft(first.definition).repaired).toBe(false);
  });

  it('preserves explicit disabled footer/field and does not create a missing footer', () => {
    const disabledFooter = definition([{ id: 'sec_footer', type: 'footer', title: 'Pie', enabled: false, order: 7, fields: [] }]);
    const disabledField = definition([{ id: 'sec_footer', type: 'footer', title: 'Pie', enabled: true, order: 7,
      fields: [{ id: 'f_disclaimer', key: 'document.non_fiscal_disclaimer', label: 'Leyenda', enabled: false, position: 'right' }] }]);
    const noFooter = definition([{ id: 'sec_header', type: 'header', title: 'Cabecera', enabled: true, order: 1 }]);

    expect(preparePosSaleTicketDraft(disabledFooter).repaired).toBe(false);
    expect(preparePosSaleTicketDraft(disabledFooter).definition.sections[0].enabled).toBe(false);
    expect(preparePosSaleTicketDraft(disabledField).repaired).toBe(false);
    expect(preparePosSaleTicketDraft(disabledField).definition.sections[0].fields?.[0].enabled).toBe(false);
    expect(preparePosSaleTicketDraft(noFooter).repaired).toBe(false);
    expect(preparePosSaleTicketDraft(noFooter).definition.sections).toHaveSize(1);
  });

  it('does not modify non-empty custom templates and deep-clones the draft', () => {
    const source = definition([{ id: 'sec_footer', type: 'footer', title: 'Pie', enabled: true, order: 7, fields: [] }],
      { custom_template: '  <p>Mi diseño</p>  ' });
    const result = preparePosSaleTicketDraft(source);
    expect(result.repaired).toBe(false);
    expect(result.definition).not.toBe(source);
    expect(result.definition.styles).not.toBe(source.styles);
    expect(result.definition.custom_template).toBe(source.custom_template);
    expect(result.definition.sections[0].fields).toEqual([]);
  });
});
