import { layawayIsOver, layawayStatusOf } from './layaway-status';

/** u6-39 · el estado de un plan separe, escrito como lo escriba cada quien. */
describe('u6-39 · qué dice el estado de un plan separe', () => {
  it.each([
    ...['Pagado y entregado', 'Ya entregado', 'Plan terminado', 'ENTREGADO', 'Se entregó', 'Entregado y pagado', 'Separe finalizado', 'Completado', 'Pagado / Entregado', 'Cerrado'].map((s) => [s, 'over', true] as const),
    ...['Separe anulado', 'Cancelado', 'ANULADA', 'Plan cancelado por falta de pago', 'Cancelado por el cliente', 'Por no pago cancelado', 'Pagado y cancelado', 'Cancelado, sin entregar'].map((s) => [s, 'cancelled', true] as const),
    ...['Sin entregar', 'No entregado', 'Pendiente por entregar', 'No se ha entregado', 'Pendiente de entrega', 'Entrega pendiente', 'Terminado sin entregar', 'Vigente', 'Activo', 'Al día', 'En mora', 'Vencido', 'Pendiente', 'No cancelado', 'Por pagar', 'Pagado parcialmente', 'Pago pendiente'].map((s) => [s, 'current', true] as const),
    ...['Pagado', 'Pago', 'Pagado, sin entregar', 'Pagado y pendiente por entregar', 'Pago completado', 'Cuota cancelada', 'Pagado en efectivo'].map((s) => [s, 'paid', true] as const),
    ...['Devuelto', 'Reembolsado', 'Retirado', 'Vencido y perdido', 'No vigente', 'Ya no está activo', 'Entregado parcialmente', 'Plazo terminado', 'Pago anulado', 'X', '3', 'Plan'].map((s) => [s, 'current', false] as const),
    ['Pagado y retirado', 'paid', false],
    ['', 'none', true],
    [null, 'none', true],
    ['-', 'none', true],
  ] as const)('«%s» → %s (entendido: %s)', (status, kind, known) => {
    expect(layawayStatusOf(status)).toEqual({ kind, known });
    expect(layawayIsOver(status)).toBe(kind === 'over' || kind === 'cancelled');
  });
});
