/**
 * QUI-1284 · «Vendedor» (f_seller) y «Cajero» (f_cashier) son dos campos
 * separados. `f_seller` solo se imprime si la plantilla lo trae encendido: una
 * plantilla guardada antes del campo imprime exactamente lo mismo.
 */
import { Test } from '@nestjs/testing';
import { PrintLayoutComposerService } from '../print-layout-composer.service';
import { PrintTemplateCompilerService } from '../print-template-compiler.service';
import { PrintFormatDefinition } from '../../interfaces/print-format.interface';
import { StandardPrintDataModel } from '../../interfaces/standard-print-data.model';

const PAPER = { format: 'thermal_80', width_mm: 80, is_roll: true, margin_mm: 1.5, copies: 1 } as const;

function data(doc: Partial<StandardPrintDataModel['document']>): StandardPrintDataModel {
  return {
    store: { name: 'Tienda' },
    document: {
      id: 1, number: '10', date: '2026-09-01', date_formatted: '01/09/2026', time: '10:00',
      state: 'finished', state_label: 'Completada', ...doc,
    },
    items: [], taxes: [],
    totals: {
      subtotal: 0, subtotal_formatted: '$0', discount_total: 0, discount_total_formatted: '$0',
      shipping_total: 0, shipping_total_formatted: '$0', tax_total: 0, tax_total_formatted: '$0',
      grand_total: 0, grand_total_formatted: '$0',
    },
  } as StandardPrintDataModel;
}

function def(fields?: Array<Record<string, unknown>>): PrintFormatDefinition {
  return {
    v: 2,
    paper: { ...PAPER },
    sections: [{ id: 'sec_doc_info', type: 'document_info', title: '', enabled: true, order: 1, ...(fields ? { fields } : {}) }],
  } as unknown as PrintFormatDefinition;
}

const cashierField = (enabled: boolean) => ({ id: 'f_cashier', key: 'document.cashier_name', label: 'Cajero', enabled });
const sellerField = (enabled: boolean) => ({ id: 'f_seller', key: 'document.seller_name', label: 'Vendedor', enabled });

describe('PrintLayoutComposerService — Vendedor y Cajero separados (QUI-1284)', () => {
  let composer: PrintLayoutComposerService;
  beforeEach(async () => {
    const mod = await Test.createTestingModule({
      providers: [PrintLayoutComposerService, PrintTemplateCompilerService],
    }).compile();
    composer = mod.get(PrintLayoutComposerService);
  });

  const both = data({ cashier_name: 'Juan Pérez', seller_name: 'Ana Ruiz' });

  it('vendedor sí, cajero no', () => {
    const html = composer.compose(def([cashierField(false), sellerField(true)]), both);
    expect(html).toContain('Vendedor: Ana Ruiz');
    expect(html).not.toContain('Cajero:');
    expect(html).not.toContain('Juan Pérez');
  });

  it('cajero sí, vendedor no', () => {
    const html = composer.compose(def([cashierField(true), sellerField(false)]), both);
    expect(html).toContain('Cajero: Juan Pérez');
    expect(html).not.toContain('Vendedor:');
    expect(html).not.toContain('Ana Ruiz');
  });

  it('ambos', () => {
    const html = composer.compose(def([cashierField(true), sellerField(true)]), both);
    expect(html).toContain('Cajero: Juan Pérez');
    expect(html).toContain('Vendedor: Ana Ruiz');
    expect(html.match(/Ana Ruiz/g)).toHaveLength(1);
  });

  it('ninguno', () => {
    const html = composer.compose(def([cashierField(false), sellerField(false)]), both);
    expect(html).not.toContain('Juan Pérez');
    expect(html).not.toContain('Ana Ruiz');
  });

  it('plantilla guardada sin f_seller: salida idéntica con y sin vendedor en los datos', () => {
    const saved = [cashierField(true)];
    const withSeller = composer.compose(def(saved), both);
    const withoutSeller = composer.compose(def(saved), data({ cashier_name: 'Juan Pérez' }));
    expect(withSeller).toBe(withoutSeller);
    expect(withSeller).not.toContain('Vendedor');
  });

  it('sección sin fields: el vendedor no aparece, el cajero sí (como hoy)', () => {
    const html = composer.compose(def(), both);
    expect(html).not.toContain('Ana Ruiz');
    expect(html).toContain('Cajero: Juan Pérez');
  });

  it('respeta la etiqueta personalizada', () => {
    const html = composer.compose(def([{ ...sellerField(true), custom_label: 'Atendió' }]), both);
    expect(html).toContain('Atendió: Ana Ruiz');
  });

  it('sin nombre de vendedor no imprime la línea', () => {
    const html = composer.compose(def([sellerField(true)]), data({ cashier_name: 'Juan Pérez' }));
    expect(html).not.toContain('Vendedor:');
  });
});
