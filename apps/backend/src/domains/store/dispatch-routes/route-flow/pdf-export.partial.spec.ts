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

  it('una parada entregada completa no dice «Parcial» (sin cambios)', () => {
    const texts = drawRow({ status: 'delivered', result: 'delivered', collected_amount: 300000 });
    expect(texts.some((t) => t.includes('Parcial'))).toBe(false);
  });
});
