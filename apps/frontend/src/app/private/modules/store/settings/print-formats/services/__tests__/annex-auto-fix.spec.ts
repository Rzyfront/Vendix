import type {
  PrintAnnexValidationRule,
  PrintFormatDefinition,
} from '../../../../../../../core/models/print-formats.model';
import { applyAnnexAutoFix } from '../annex-auto-fix';

/**
 * QUI-1199 (P9) · «Corregir» del panel del Anexo Técnico DIAN en el editor de
 * impresión: enciende lo que la regla pide y nunca toca el borrador original.
 */
function definition(overrides: Partial<PrintFormatDefinition> = {}): PrintFormatDefinition {
  return {
    paper: { format: 'thermal_80', width_mm: 80, is_roll: true, margin_mm: 2, copies: 1 },
    sections: [
      {
        id: 'sec_header',
        type: 'header',
        title: 'Encabezado',
        enabled: false,
        order: 1,
        fields: [{ id: 'f_nit', key: 'store.tax_id', label: 'NIT', enabled: false }],
      },
    ],
    columns: [{ id: 'qty', key: 'quantity', label: 'Cant.', width_percent: 100, enabled: false }],
    ...overrides,
  } as unknown as PrintFormatDefinition;
}

const rule = (overrides: Partial<PrintAnnexValidationRule>): PrintAnnexValidationRule =>
  ({ id: 'regla', ...overrides }) as PrintAnnexValidationRule;

describe('applyAnnexAutoFix (QUI-1199 P9)', () => {
  it('enciende la sección, el campo y la columna que pide la regla sin mutar el borrador', () => {
    const original = definition();
    const fixed = applyAnnexAutoFix(
      original,
      'pos_electronic_invoice',
      rule({ fixAction: { sectionId: 'sec_header', fieldKey: 'f_nit', columnKey: 'col_qty' } } as never),
    )!;

    expect(fixed.sections[0].enabled).toBeTrue();
    expect(fixed.sections[0].fields![0].enabled).toBeTrue();
    expect(fixed.columns![0].enabled).toBeTrue();
    expect(original.sections[0].enabled).toBeFalse();
  });

  it('agrega el campo de empresa que falta', () => {
    const fixed = applyAnnexAutoFix(
      definition(),
      'pos_electronic_invoice',
      rule({ fixAction: { companyFieldKey: 'tax_id' } } as never),
    )!;
    expect(fixed.company_block?.fields).toEqual([jasmine.objectContaining({ key: 'tax_id', enabled: true })]);
  });

  it('en el ticket POS vuelve a poner la Leyenda No Fiscal en un pie visible', () => {
    const fixed = applyAnnexAutoFix(definition(), 'pos_sale_ticket', rule({ id: 'pos_non_fiscal_disclaimer' }))!;
    const footer = fixed.sections.find((section) => section.type === 'footer')!;
    expect(footer.enabled).toBeTrue();
    expect(footer.fields).toEqual([
      jasmine.objectContaining({ id: 'f_disclaimer', key: 'document.non_fiscal_disclaimer', enabled: true }),
    ]);
  });

  it('en una plantilla personalizada agrega la variable de la leyenda una sola vez', () => {
    const custom = definition({ custom_template: '<p>Hola</p>' });
    const fixed = applyAnnexAutoFix(custom, 'pos_sale_ticket', rule({ id: 'pos_non_fiscal_disclaimer' }))!;
    expect(fixed.custom_template).toBe('<p>Hola</p>\n<p>{{document.non_fiscal_disclaimer}}</p>');
    const again = applyAnnexAutoFix(fixed, 'pos_sale_ticket', rule({ id: 'pos_non_fiscal_disclaimer' }))!;
    expect(again.custom_template).toBe(fixed.custom_template);
  });

  it('la regla de la leyenda no aplica a otros formatos', () => {
    expect(applyAnnexAutoFix(definition(), 'quotation', rule({ id: 'pos_non_fiscal_disclaimer' }))).toBeNull();
  });
});
