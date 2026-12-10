import { refundNoteCandidateIds } from './refund-note-mapping.util';

/**
 * nc-reembolso — la sugerencia «¿Emitir la nota crédito de este reembolso?»
 * sale SOLO del «pendiente de NC» del backend (`pending_nc_refund_ids`), que
 * cuenta toda NC vigente de la factura, esté o no ligada al reembolso.
 */
describe('refundNoteCandidateIds (sugerencia de NC por reembolso)', () => {
  const refund = (id: number, extra: Record<string, unknown> = {}) => ({
    id,
    state: 'completed',
    amount: 1000,
    shipping_refund: 0,
    refund_items: [{ id: id * 10 }],
    ...extra,
  });

  it('orden reembolsada ya cubierta por una NC (ligada o no): no sugiere nada', () => {
    expect(refundNoteCandidateIds([refund(11)], [], true).size).toBe(0);
  });

  it('cobertura parcial: sugiere solo el reembolso que el backend deja pendiente', () => {
    const ids = refundNoteCandidateIds([refund(11), refund(12)], [12], true);
    expect([...ids]).toEqual([12]);
  });

  it('sin cobertura cargada no sugiere (no ofrece una NC duplicada)', () => {
    expect(refundNoteCandidateIds([refund(11)], null, true).size).toBe(0);
    expect(refundNoteCandidateIds([refund(11)], undefined, true).size).toBe(0);
  });

  it('orden sin factura electrónica aceptada: nada fiscal que sugerir', () => {
    expect(refundNoteCandidateIds([refund(11)], [11], false).size).toBe(0);
  });

  it('respeta las guardas locales: solo completados, con monto y con detalle', () => {
    const ids = refundNoteCandidateIds(
      [
        refund(11),
        refund(12, { state: 'pending_approval' }),
        refund(13, { amount: 0 }),
        refund(14, { refund_items: [], shipping_refund: 0 }),
        refund(15, { refund_items: [], shipping_refund: 500 }),
      ],
      [11, 12, 13, 14, 15],
      true,
    );
    expect([...ids]).toEqual([11, 15]);
  });
});
