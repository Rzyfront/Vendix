import {
  PrintColumnDefinition,
  PrintFormatDefinition,
} from '../../../../../../../core/models/print-formats.model';
import {
  POS_DISCLAIMER_REQUIRED_MESSAGE,
  collectDraftSaveBlockers,
  enabledColumnsWidth,
  hasPosDisclaimer,
} from '../draft-save-blockers';

/**
 * QUI-1199 E-P6/E-P8: el editor explica antes de enviar por qué no se puede
 * guardar, con las mismas reglas del backend (columnas = 100 %, leyenda no
 * fiscal del ticket POS).
 */
describe('draft-save-blockers', () => {
  const paper = { format: 'thermal_80' as const, width_mm: 80, is_roll: true, copies: 1 };
  const footerWithDisclaimer = (enabled: boolean, footerEnabled = true) => ({
    id: 'sec_footer', type: 'footer', title: 'Pie', enabled: footerEnabled, order: 1,
    fields: [{ id: 'f_disclaimer', key: 'document.non_fiscal_disclaimer', label: 'Leyenda', enabled }],
  });

  it('cuenta como visibles las columnas sin `enabled` explícito, igual que el backend', () => {
    const def: PrintFormatDefinition = {
      paper, sections: [],
      columns: [
        // Columna guardada sin `enabled` (datos legados): cuenta como visible.
        { id: 'a', key: 'name', label: 'A', width_percent: 70, align: 'left' } as unknown as PrintColumnDefinition,
        { id: 'b', key: 'qty', label: 'B', enabled: false, width_percent: 50, align: 'right' },
      ],
    };
    expect(enabledColumnsWidth(def)).toBe(70);
    expect(enabledColumnsWidth({ paper, sections: [] })).toBeNull();
  });

  it('E-P6: columnas que no suman 100 bloquean con el total actual', () => {
    const def: PrintFormatDefinition = {
      paper, sections: [],
      columns: [
        { id: 'a', key: 'name', label: 'A', enabled: true, width_percent: 60, align: 'left' },
        { id: 'b', key: 'qty', label: 'B', enabled: true, width_percent: 30, align: 'right' },
      ],
    };
    expect(collectDraftSaveBlockers('quotation', def)).toEqual([
      'Los anchos de las columnas visibles deben sumar 100 % (hoy suman 90 %). Usa «Balancear anchos automáticamente» en Columnas o corrígelos a mano.',
    ]);
  });

  it('E-P8: ticket POS sin leyenda visible (campo o pie ocultos) bloquea; con ella no', () => {
    expect(collectDraftSaveBlockers('pos_sale_ticket', { paper, sections: [footerWithDisclaimer(false)] } as PrintFormatDefinition))
      .toEqual([POS_DISCLAIMER_REQUIRED_MESSAGE]);
    expect(collectDraftSaveBlockers('pos_sale_ticket', { paper, sections: [footerWithDisclaimer(true, false)] } as PrintFormatDefinition))
      .toEqual([POS_DISCLAIMER_REQUIRED_MESSAGE]);
    expect(collectDraftSaveBlockers('pos_sale_ticket', { paper, sections: [footerWithDisclaimer(true)] } as PrintFormatDefinition))
      .toEqual([]);
  });

  it('E-P8: otros formatos no exigen la leyenda', () => {
    expect(collectDraftSaveBlockers('kitchen_ticket', { paper, sections: [] })).toEqual([]);
  });

  it('plantilla personalizada POS: acepta la variable con o sin espacios y pide incluirla si falta', () => {
    expect(hasPosDisclaimer({ paper, sections: [], custom_template: '<p>{{ document.non_fiscal_disclaimer }}</p>' })).toBeTrue();
    expect(hasPosDisclaimer({ paper, sections: [], custom_template: '<p>{{document.non_fiscal_disclaimer}}</p>' })).toBeTrue();
    const blockers = collectDraftSaveBlockers('pos_sale_ticket', { paper, sections: [], custom_template: '<p>Hola</p>' });
    expect(blockers.length).toBe(1);
    expect(blockers[0]).toContain('{{document.non_fiscal_disclaimer}}');
  });
});
