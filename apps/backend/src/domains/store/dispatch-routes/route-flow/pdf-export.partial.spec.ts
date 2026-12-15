import { PdfExportService } from './pdf-export.service';

/** QUI-1127 (review P2-2) — the route sheet PDF marks a partial stop. */
describe('PdfExportService — parada con entrega parcial', () => {
  const drawRow = (stop: Record<string, unknown>) => {
    const service = new PdfExportService();
    const text = jest.fn();
    const doc: any = new Proxy(
      { y: 0 },
      {
        get(target, property) {
          if (property === 'y') return target.y;
          if (property === 'text')
            return (...args: unknown[]) => {
              text(...args);
              return doc;
            };
          return () => doc;
        },
      },
    );
    const layout = (service as any).resolveLayout();
    (service as any).drawStopRow(
      doc,
      layout,
      {
        stop_sequence: 1,
        is_prepaid: false,
        collected_amount: 0,
        dispatch_note: {
          dispatch_number: 'REM-900',
          customer_name: 'Cliente Uno',
          grand_total: 300000,
        },
        ...stop,
      },
      true,
      20,
      30,
      [30, 70, 160, 80, 30, 30, 80],
      ['left', 'left', 'left', 'right', 'center', 'center', 'right'],
    );
    return text.mock.calls.map((c) => c[0] as string);
  };

  it('imprime «Parcial» y el valor no entregado bajo el valor de la remisión', () => {
    const texts = drawRow({
      status: 'partial',
      result: 'partial',
      collected_amount: 200000,
      undelivered_amount: 100000,
    });
    const note = texts.find((t) => t.startsWith('Parcial'));
    expect(note).toBeDefined();
    expect(note).toContain('no entr.');
    expect(note).toContain('100.000');
  });

  it('una parada parcial prepagada dice «Pagada · Parcial…»', () => {
    const texts = drawRow({
      status: 'partial',
      result: 'partial',
      is_prepaid: true,
      undelivered_amount: 100000,
    });
    expect(texts.some((t) => t.startsWith('Pagada · Parcial'))).toBe(true);
  });

  it('datáfono pendiente: «Por cobrar con datáfono» con el monto, nunca «Pagada»', () => {
    const texts = drawRow({ status: 'pending', is_prepaid: true, card_due_amount: 120000 });
    const line = texts.find((t) => t.startsWith('Por cobrar con datáfono'));
    expect(line).toContain('120.000');
    expect(texts.some((t) => t.includes('Pagada'))).toBe(false);
  });

  it('datáfono ya confirmado: vuelve a decir «Pagada»', () => {
    const texts = drawRow({ status: 'pending', is_prepaid: true, card_due_amount: 0 });
    expect(texts).toContain('Pagada');
    expect(texts.some((t) => t.includes('datáfono'))).toBe(false);
  });

  it('el resumen no suma el datáfono pendiente como prepagado', () => {
    const text = jest.fn();
    const doc: any = new Proxy(
      { y: 0 },
      {
        get: (target, property) =>
          property === 'y'
            ? target.y
            : (...args: unknown[]) => {
                if (property === 'text') text(...args);
                return doc;
              },
      },
    );
    const service = new PdfExportService();
    (service as any).drawTotals(doc, (service as any).resolveLayout(), {
      total_to_collect: 0,
      total_prepaid: 200000,
      stops: [
        { status: 'pending', is_prepaid: true, card_due_amount: 120000, dispatch_note: { grand_total: 120000 } },
        { status: 'pending', is_prepaid: true, card_due_amount: 0, dispatch_note: { grand_total: 80000 } },
      ],
    });
    const texts = text.mock.calls.map((c) => c[0] as string);
    expect(texts[texts.indexOf('Por cobrar con datáfono:') + 1]).toContain('120.000');
    expect(texts[texts.indexOf('Total prepagado:') + 1]).toContain('80.000');
  });

  it('una parada entregada completa no dice «Parcial» (sin cambios)', () => {
    const texts = drawRow({ status: 'delivered', result: 'delivered', collected_amount: 300000 });
    expect(texts.some((t) => t.includes('Parcial'))).toBe(false);
  });
});
