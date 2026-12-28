import { isServedLine, removeBlockedReason, SERVED_LINE_WHERE, ServedLineCandidate, servedLineReason } from './served-line.util';

/** Evaluates the database filter on one line with Prisma's semantics for the operators it uses. */
function matchesWhere(line: ServedLineCandidate): boolean {
  const where = SERVED_LINE_WHERE;
  if (line.cancelled_at !== where.cancelled_at || line.service_line_kind !== where.service_line_kind) return false;
  return where.OR.some((clause) => {
    if ('delivered_at' in clause) return line.delivered_at !== null;
    if ('inventory_consumed_at_fire' in clause) return line.inventory_consumed_at_fire === clause.inventory_consumed_at_fire;
    return (line.kitchen_ticket_items?.length ?? 0) > 0;
  });
}

describe('served-line.util (D9: una sola regla de «lo servido»)', () => {
  const base: ServedLineCandidate = {
    product_name: 'Gaseosa',
    cancelled_at: null,
    service_line_kind: null,
    delivered_at: null,
    inventory_consumed_at_fire: false,
    kitchen_ticket_items: [],
  };
  const when = new Date('2026-12-08T15:00:00Z');
  const cases: Array<[string, Partial<ServedLineCandidate>, boolean]> = [
    ['sin enviar ni entregar', {}, false],
    ['entregada', { delivered_at: when }, true],
    ['consumida al enviar a cocina', { inventory_consumed_at_fire: true }, true],
    ['con fila en el KDS', { kitchen_ticket_items: [{ id: 1 }] }, true],
    ['entregada y cancelada desde la orden', { delivered_at: when, cancelled_at: when }, false],
    ['en cocina y cancelada en cocina', { kitchen_ticket_items: [{ id: 1 }], cancelled_at: when }, false],
    ['línea de servicio (alquiler) entregada', { delivered_at: when, service_line_kind: 'rental' }, false],
  ];

  it.each(cases)('%s → %s en memoria y en la base', (_label, over, served) => {
    const line = { ...base, ...over };
    expect(isServedLine(line)).toBe(served);
    expect(matchesWhere(line)).toBe(served);
  });

  it('el motivo dice si se entregó o se envió a cocina', () => {
    expect(servedLineReason({ product_name: 'Gaseosa', delivered_at: when })).toBe(
      'Gaseosa ya se entregó al cliente: cobra la cuenta y finaliza la atención, o cancela lo servido desde la orden.',
    );
    expect(servedLineReason({ product_name: 'Sopa', delivered_at: null })).toContain('Sopa ya se envió a cocina');
  });

  it('quitar: cada hecho con su motivo; una línea viva sin enviar ni producir se puede quitar', () => {
    const fired = 'Ya se envió a cocina / ya se entregó: cancélalo desde el detalle de la orden';
    expect(removeBlockedReason(base, false, false)).toBeNull();
    expect(removeBlockedReason({ ...base, cancelled_at: when }, false, false)).toBe('Gaseosa se canceló: no se cobra y queda como registro.');
    expect(removeBlockedReason({ ...base, delivered_at: when }, false, false)).toBe(fired);
    // A KDS row, even a cancelled one, keeps the ticket history.
    expect(removeBlockedReason({ ...base, kitchen_ticket_items: [{ id: 1 }] }, false, false)).toBe(fired);
    expect(removeBlockedReason({ ...base, inventory_consumed_at_fire: true }, false, false)).toBe(fired);
    expect(removeBlockedReason(base, true, false)).toBe('Gaseosa ya se produjo; no se puede quitar de la cuenta.');
  });

  it('QUI-1458: lo que espera en la barra se puede quitar, como en la mesa; un plato con comanda, no', () => {
    const row = (status: string, is_delivery_only = true) => ({ ...base, kitchen_ticket_items: [{ id: 1, status, is_delivery_only }] });
    expect(removeBlockedReason(row('pending'), false, false, true)).toBeNull();
    expect(removeBlockedReason(row('ready'), false, false, true)).toBeNull();
    expect(removeBlockedReason(row('delivered'), false, false, true)).not.toBeNull();
    for (const status of ['pending', 'in_preparation', 'ready', 'cancelled']) {
      expect(removeBlockedReason(row(status, false), false, false, true)).not.toBeNull();
      // Con «Entregas automáticas» apagada, cualquier fila bloquea, también la de la barra.
      expect(removeBlockedReason(row(status), false, false)).not.toBeNull();
      expect(removeBlockedReason(row(status, false), false, false)).not.toBeNull();
    }
  });

  it('cobrada: el motivo es CHARGED y gana sobre entregado, cocina y producido; la cancelada conserva el suyo', () => {
    const charged = 'Ya está cobrado: reembólsalo desde el detalle de la orden';
    expect(removeBlockedReason(base, false, true)).toBe(charged);
    expect(removeBlockedReason({ ...base, delivered_at: when, kitchen_ticket_items: [{ id: 1 }] }, true, true)).toBe(charged);
    expect(removeBlockedReason({ ...base, cancelled_at: when }, false, true)).toBe('Gaseosa se canceló: no se cobra y queda como registro.');
  });
});
