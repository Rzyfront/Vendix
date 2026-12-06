import type { OrderEvent } from '../../interfaces/order.interface';
import {
  auditEventLabel,
  legacyAuditRow,
  matchesOrderHistoryFilter,
  orderEventCategory,
  orderEventChanges,
  orderEventReason,
  ORDER_HISTORY_PILL_MAX,
} from './order-history-audit.util';
import { orderEventLabel, orderStateLabel } from './order-details-page.component';

const evt = (overrides: Partial<OrderEvent>): OrderEvent => ({
  id: 1,
  event_type: 'order_updated',
  from_state: null,
  to_state: null,
  actor: { user_id: 42, name: 'Ana Lopez' },
  actor_source: 'http',
  payment_id: null,
  order_item_id: null,
  amount: null,
  payload: null,
  created_at: '2026-12-06T18:00:00.000Z',
  ...overrides,
});

const fmt = {
  money: (amount: number | string) => `$${Number(amount).toLocaleString('es-CO')}`,
  date: (iso: string) => `fecha:${iso}`,
};

describe('order-history-audit.util', () => {
  describe('títulos', () => {
    const money = (a: number | string | null | undefined) => `$${a}`;

    it('Orden creada con su canal', () => {
      expect(
        orderEventLabel(evt({ event_type: 'order_created', payload: { channel: 'pos' } }), money),
      ).toBe('Orden creada — POS');
    });

    it('Estado forzado vs cambio manual legal', () => {
      expect(
        orderEventLabel(
          evt({
            event_type: 'state_forced',
            from_state: 'cancelled',
            to_state: 'processing',
            payload: { forced: true, reason: 'Reabrir' },
          }),
          money,
        ),
      ).toBe(`Estado forzado: ${orderStateLabel('cancelled')} → ${orderStateLabel('processing')}`);
      expect(
        auditEventLabel(
          evt({ event_type: 'state_forced', from_state: 'processing', to_state: 'shipped', payload: { forced: false } }),
          orderStateLabel,
        ),
      ).toContain('Cambio manual de estado');
    });

    it('ítems agregados, quitados y modificados nombran el producto', () => {
      expect(
        auditEventLabel(
          evt({ event_type: 'item_added', payload: { product_name: 'Papas', quantity: 2 } }),
          orderStateLabel,
        ),
      ).toBe('Ítem agregado — 2 × Papas');
      expect(
        auditEventLabel(evt({ event_type: 'item_removed', payload: { product_name: 'Gaseosa' } }), orderStateLabel),
      ).toBe('Ítem quitado — Gaseosa');
      expect(
        auditEventLabel(evt({ event_type: 'item_updated', payload: { product_name: 'Hamburguesa' } }), orderStateLabel),
      ).toBe('Ítem modificado — Hamburguesa');
    });

    it('los tipos previos conservan su título de siempre', () => {
      expect(auditEventLabel(evt({ event_type: 'payment_registered' }), orderStateLabel)).toBeNull();
      expect(orderEventLabel(evt({ event_type: 'customer_changed' }), money)).toBe('Cliente cambiado');
    });
  });

  describe('cambios «de X a Y»', () => {
    it('nota interna con valor anterior y nuevo', () => {
      const changes = orderEventChanges(
        evt({ payload: { changes: [{ field: 'internal_notes', from: 'Vieja', to: 'Nueva' }] } }),
        fmt,
      );
      expect(changes).toEqual([
        { field: 'internal_notes', label: 'Nota interna', from: 'Vieja', to: 'Nueva', full: null },
      ]);
    });

    it('dinero con formato de moneda y vacío legible', () => {
      const [total, alias] = orderEventChanges(
        evt({
          payload: {
            changes: [
              { field: 'grand_total', from: 15000, to: 18000 },
              { field: 'customer_alias', from: null, to: 'Mesa 5' },
            ],
          },
        }),
        fmt,
      );
      expect(total.from).toBe(fmt.money(15000));
      expect(total.to).toBe(fmt.money(18000));
      expect(alias).toEqual(jasmine.objectContaining({ from: 'vacío', to: 'Mesa 5' }));
    });

    it('texto largo: píldora recortada y texto completo para el tooltip', () => {
      const long = 'x'.repeat(ORDER_HISTORY_PILL_MAX + 10);
      const [change] = orderEventChanges(
        evt({ payload: { changes: [{ field: 'notes', from: 'corta', to: long }] } }),
        fmt,
      );
      expect(change.to.length).toBe(ORDER_HISTORY_PILL_MAX);
      expect(change.to.endsWith('…')).toBeTrue();
      expect(change.full).toBe(`Nota del cliente: «corta» → «${long}»`);
    });

    it('sin cambios en el payload no muestra nada', () => {
      expect(orderEventChanges(evt({ payload: null }), fmt)).toEqual([]);
    });

    it('motivo del evento', () => {
      expect(orderEventReason(evt({ payload: { reason: '  Reabrir venta ' } }))).toBe('Reabrir venta');
      expect(orderEventReason(evt({ payload: {} }))).toBeNull();
    });
  });

  describe('filtros por tipo', () => {
    it('clasifica estados, ítems, pagos y ediciones', () => {
      expect(orderEventCategory(evt({ event_type: 'order_created' }))).toBe('state');
      expect(orderEventCategory(evt({ event_type: 'state_forced' }))).toBe('state');
      expect(orderEventCategory(evt({ event_type: 'item_added' }))).toBe('items');
      expect(orderEventCategory(evt({ event_type: 'refund_created' }))).toBe('payments');
      expect(orderEventCategory(evt({ event_type: 'order_updated' }))).toBe('edits');
    });

    it('«Todo» deja pasar cualquier evento; un filtro solo su categoría', () => {
      const item = evt({ event_type: 'item_removed' });
      expect(matchesOrderHistoryFilter(item, 'all')).toBeTrue();
      expect(matchesOrderHistoryFilter(item, 'items')).toBeTrue();
      expect(matchesOrderHistoryFilter(item, 'payments')).toBeFalse();
    });
  });

  describe('orden anterior al historial inmutable (legacy_audit)', () => {
    it('devuelve la fila cruda de audit_logs para etiquetarla como siempre', () => {
      const row = { action: 'UPDATE', old_values: { state: 'created' }, new_values: { state: 'processing' } };
      expect(legacyAuditRow(evt({ event_type: 'legacy_audit', payload: { audit_log: row } }))).toEqual(row);
    });

    it('sin fila cruda devuelve un objeto vacío y en otros eventos null', () => {
      expect(legacyAuditRow(evt({ event_type: 'legacy_audit', payload: null }))).toEqual({});
      expect(legacyAuditRow(evt({ event_type: 'order_updated' }))).toBeNull();
    });

    it('no muestra píldoras de cambios ni motivo y solo aparece en «Todo»', () => {
      const legacy = evt({
        event_type: 'legacy_audit',
        payload: { audit_log: { action: 'CREATE', old_values: null, new_values: { state: 'created' } } },
      });
      expect(orderEventChanges(legacy, fmt)).toEqual([]);
      expect(orderEventReason(legacy)).toBeNull();
      expect(matchesOrderHistoryFilter(legacy, 'all')).toBeTrue();
      expect(matchesOrderHistoryFilter(legacy, 'edits')).toBeFalse();
    });
  });
});
