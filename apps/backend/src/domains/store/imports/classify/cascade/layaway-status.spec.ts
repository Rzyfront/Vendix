import { layawayIsOver, layawayStatusOf } from './layaway-status';

/** u6-39 · el estado de un plan separe, escrito como lo escriba cada quien. */
describe('u6-39 · qué dice el estado de un plan separe', () => {
  it.each([
    ...['Pagado y entregado', 'Ya entregado', 'Plan terminado', 'ENTREGADO', 'Se entregó', 'Entregado y pagado', 'Separe finalizado', 'Completado', 'Pagado / Entregado', 'Cerrado', 'Pago y entregado', 'Pago total y entregado', 'Saldo cancelado y entregado', 'Abonos completos y entregado', 'Pago y finalizado'].map((s) => [s, 'over', true] as const),
    ...['Separe anulado', 'Cancelado', 'ANULADA', 'Plan cancelado por falta de pago', 'Cancelado por el cliente', 'Por no pago cancelado', 'Pagado y cancelado', 'Cancelado, sin entregar'].map((s) => [s, 'cancelled', true] as const),
    ...['Sin entregar', 'No entregado', 'Pendiente por entregar', 'No se ha entregado', 'Pendiente de entrega', 'Entrega pendiente', 'Terminado sin entregar', 'Vigente', 'Activo', 'Al día', 'En mora', 'Vencido', 'Pendiente', 'No cancelado', 'Por pagar', 'Pagado parcialmente', 'Pago pendiente', 'Pago al día', 'Pago atrasado', 'Pago vencido', 'Pago en mora', 'En mora de pago', 'Vigente, pago al día', 'Activo - cuota 3 cancelada', 'Vigente, cuota 2 pagada'].map((s) => [s, 'current', true] as const),
    ...['Pagado', 'Pago', 'Pagado, sin entregar', 'Pagado y pendiente por entregar', 'Pago completado', 'Cuota cancelada', 'Pagado en efectivo', 'Pago total', 'Cuota paga', 'Vigente, pagado'].map((s) => [s, 'paid', true] as const),
    ...['Devuelto', 'Reembolsado', 'Retirado', 'Vencido y perdido', 'No vigente', 'Ya no está activo', 'Entregado parcialmente', 'Plazo terminado', 'Pago anulado', 'Pago mensual', 'Abono entregado', 'X', '3', 'Plan'].map((s) => [s, 'current', false] as const),
    // Round 2: who did it, to what, and the «no» that comes after.
    ...['No le han entregado', 'No se le ha entregado', 'No hemos entregado', 'No les hemos entregado', 'Entregado: no', 'Entregado - No', 'Cancelado: no', 'Listo para entregar', 'Listo para entrega'].map((s) => [s, 'current', true] as const),
    ...['Pagado, no se le ha entregado', 'Terminó de pagar', 'Finalizó pagos', 'Completado el pago', 'Pagado, entregado: no'].map((s) => [s, 'paid', true] as const),
    ...['Lleva cancelado 120.000', 'Va cancelado $50.000', 'Cancelado $50.000', 'Ya canceló la primera cuota', 'Canceló la inicial', 'Se canceló abono', 'Cancelada cuota inicial', 'Canceló 2 cuotas', 'Entregó la cédula', 'Entregó $50.000', 'Terminó contrato'].map((s) => [s, 'current', false] as const),
    ...['Entregado pendiente de pago', 'Entregado, pendiente saldo', 'Terminado, saldo 0', 'Entregado 15/12/2026'].map((s) => [s, 'over', true] as const),
    ...['Cancelado 15/12/2026', 'Se canceló', 'Cliente canceló', 'Cancelado, no pagó'].map((s) => [s, 'cancelled', true] as const),
    // Round 3: a delivery said another way, nothing owed, and only part of it handed over.
    ...['Entrega completa', 'Entrega total', 'Entregamos', 'Ya lo entregamos', 'Lo entregué', 'Entrega', 'Entreg.', 'Entregaron', 'Vigente, entrega total'].map((s) => [s, 'current', false] as const),
    ...['No debe', 'Sin saldo', 'Sin deuda', 'Saldo 0', 'Saldo: $0', 'Saldo 0,00', 'Saldo en 0', 'Debe 0', 'Sin cuotas pendientes', '0 cuotas pendientes', 'Vigente, sin saldo'].map((s) => [s, 'current', false] as const),
    ...['Entregado el TV, falta el radio', 'Entregado, falta radio', 'Entregado 1 de 2', 'Entregado uno de los dos', 'Vigente - entregado 1 de 2', 'Pendiente, entregado el radio', 'Entregado menos el radio', 'Solo entregado el TV', 'Vigente, entregado', 'Entregado TV, sin entregar radio', 'Entregado 0 de 2'].map((s) => [s, 'current', false] as const),
    ...['Entrega: pendiente', 'La entrega está pendiente', 'Falta la entrega', 'Sin entrega', 'Entregar', 'No entregamos', 'Entregado: 0', 'Vigente. Entregado: 0', 'Pendiente saldo', 'Sin abonos', 'Saldo 50.000', 'Saldo 05/01/2027', 'Vigente, falta saldo'].map((s) => [s, 'current', true] as const),
    ...['Pagado, saldo 0', 'Pagado, sin saldo', 'Pagado, entrega pendiente'].map((s) => [s, 'paid', true] as const),
    ...['Entregado, falta pagar', 'Entregado, saldo pendiente', 'Entregado, pendiente $50.000', 'Entregado, falta 1 cuota', 'Apartado entregado', 'Entregado sin pendientes', 'Entregado 2 de 2', 'Entregado, no debe', 'Entregado el 05/12/2026', 'Entregado 10 de diciembre'].map((s) => [s, 'over', true] as const),
    ...['Pagado, entregado 1 de 2', 'Pagado 3 de 6', 'Pagó 3 de 6', 'Pago 1 de 2'].map((s) => [s, 'paid', false] as const),
    ...['Proceso terminado', 'Entregado 15 de 2026', 'Pagado 6 de 6 y entregado'].map((s) => [s, 'over', true] as const),
    ...['En proceso, entregado', 'En curso, entregado el radio'].map((s) => [s, 'current', false] as const),
    ...['Cuota 3 de 6 pagada', 'Pagado 6 de 6'].map((s) => [s, 'paid', true] as const),
    ['Pagado y retirado', 'paid', false],
    ['', 'none', true],
    [null, 'none', true],
    ['-', 'none', true],
  ] as const)('«%s» → %s (entendido: %s)', (status, kind, known) => {
    expect(layawayStatusOf(status)).toEqual({ kind, known });
    expect(layawayIsOver(status)).toBe(kind === 'over' || kind === 'cancelled');
  });
});
