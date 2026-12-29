import {
  buildPlatformNotePayload,
  estimateLinesTotal,
  exceedsCreditBalance,
  lineDiscount,
  validatePlatformNote,
  type PlatformNoteFormLine,
  type PlatformNoteFormState,
} from './platform-invoice-note-payload.util';

const baseState: PlatformNoteFormState = {
  relatedInvoiceId: 42,
  noteType: 'credit_note',
  conceptCode: '2',
  reason: '  Factura emitida por error  ',
  mode: 'total',
  lines: [
    { description: 'Plan Pro', quantity: 1, unit_price: 100000, unit_code: 'EA', tax_rate: 19 },
  ],
};

describe('platform invoice note payload', () => {
  it('total credit note sends no items', () => {
    const body = buildPlatformNotePayload(baseState);
    expect(body).toEqual({
      related_invoice_id: 42,
      note_concept_code: '2',
      reason: 'Factura emitida por error',
    });
    expect('items' in body).toBe(false);
  });

  it('sends the key of this opening, so a retry is recognized', () => {
    const body = buildPlatformNotePayload({ ...baseState, requestKey: 'k-1' });
    expect(body.request_key).toBe('k-1');
  });

  it('by-lines credit note sends numeric items and omits tax_rate', () => {
    const body = buildPlatformNotePayload({
      ...baseState,
      mode: 'lines',
      lines: [
        { description: ' Plan Pro ', quantity: 2 as number, unit_price: Number('50000'), unit_code: 'EA', tax_rate: 19 },
        { description: 'Extra', quantity: 1, unit_price: 10, tax_rate: 0 },
      ],
    });
    expect(body.items).toEqual([
      { description: 'Plan Pro', quantity: 2, unit_price: 50000, unit_code: 'EA' },
      { description: 'Extra', quantity: 1, unit_price: 10 },
    ]);
  });

  it('debit note always sends items, even when mode is total', () => {
    const body = buildPlatformNotePayload({ ...baseState, noteType: 'debit_note' });
    expect(body.items?.length).toBe(1);
  });

  it('estimates totals with tax and detects balance overflow', () => {
    expect(estimateLinesTotal(baseState.lines)).toBe(119000);
    expect(exceedsCreditBalance(119000.01, 119000)).toBe(true);
    expect(exceedsCreditBalance(119000, 119000)).toBe(false);
  });

  it('validates reason, concept and lines', () => {
    expect(validatePlatformNote(baseState)).toEqual([]);
    expect(validatePlatformNote({ ...baseState, conceptCode: '', reason: ' ' })).toEqual([
      'Selecciona el concepto DIAN.',
      'El motivo es obligatorio.',
    ]);
    expect(
      validatePlatformNote({ ...baseState, reason: 'x'.repeat(501) }),
    ).toContain('El motivo no puede superar 500 caracteres.');
    expect(
      validatePlatformNote({ ...baseState, mode: 'lines', lines: [] }),
    ).toContain('Agrega al menos una línea.');
  });

  /** QUI-1496: la factura ya trae el IVA adentro; la pantalla no lo suma otra vez. */
  describe('impuesto incluido', () => {
    const taxes = [{ tax_type: 'IVA', rate: 0.19, is_inclusive: true }];
    const hours: PlatformNoteFormLine = {
      description: 'Horas',
      quantity: 4,
      unit_price: 40000,
      tax_rate: 19,
      inclusive_taxes: taxes,
      source: {
        source_position: 1,
        quantity: 4,
        unit_price: 40000,
        discount_amount: 0,
        taxes,
        closing: null,
      },
    };

    it('estima $160.000 por la línea completa y $40.000 por 1 de 4', () => {
      expect(estimateLinesTotal([hours])).toBe(160000);
      expect(estimateLinesTotal([{ ...hours, quantity: 1 }])).toBe(40000);
    });

    it('arrastra el descuento de la factura y lo suelta si cambia el precio', () => {
      const discounted = {
        ...hours,
        quantity: 1,
        source: { ...hours.source!, discount_amount: 10000 },
      };
      expect(lineDiscount(discounted)).toBe(2500);
      expect(estimateLinesTotal([discounted])).toBe(37500);
      const typed = { ...discounted, unit_price: 5000 };
      expect(lineDiscount(typed)).toBe(0);
      expect(estimateLinesTotal([typed])).toBe(5000);
    });

    it('envía la línea de la factura sólo cuando el impuesto va incluido', () => {
      const body = buildPlatformNotePayload({
        ...baseState,
        mode: 'lines',
        lines: [hours, ...baseState.lines],
      });
      expect(body.items?.[0].source_position).toBe(1);
      expect('source_position' in body.items![1]).toBe(false);
    });
  });
});
