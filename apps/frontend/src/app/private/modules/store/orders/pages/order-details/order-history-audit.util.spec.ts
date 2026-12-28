import type { OrderEvent } from '../../interfaces/order.interface';
import {
  auditEventLabel,
  legacyAuditRow,
  matchesOrderHistoryFilter,
  orderEventCategory,
  orderEventChanges,
  orderEventReason,
  ORDER_HISTORY_PILL_MAX,
  shippingOverrideEventLabel,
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

    it('la entrega automática se distingue, y si falló dice por qué (QUI-1458)', () => {
      const delivered = evt({ event_type: 'item_delivered', payload: { automatic: true } });
      expect(orderEventLabel(delivered, money)).toBe('Entregado automáticamente');
      const byHand = evt({ event_type: 'item_delivered' });
      expect(orderEventLabel(byHand, money)).not.toBe('Entregado automáticamente');
      const failed = evt({
        event_type: 'item_auto_delivery_failed',
        payload: { product_name: 'Agua', reason: 'No hay existencias suficientes.' },
      });
      expect(orderEventLabel(failed, money)).toBe(
        'No se pudo entregar automáticamente — Agua: No hay existencias suficientes.',
      );
      expect(orderEventCategory(failed)).toBe('items');
      const waits = (waits_for?: string) =>
        orderEventLabel(
          evt({ event_type: 'item_awaiting_confirmation', payload: { product_name: 'Agua', waits_for } }),
          money,
        );
      expect(waits('payment')).toBe('Se entrega automáticamente al cobrar — Agua');
      expect(waits('sent')).toBe('Se entrega automáticamente al enviar el pedido — Agua');
      expect(waits('confirmation')).toBe('Pedido por QR: se entrega al enviarse o cobrarse — Agua');
    });

    it('Pedido programado con su fecha en la zona de la tienda', () => {
      expect(
        orderEventLabel(
          evt({ event_type: 'order_scheduled', payload: { channel: 'scheduled', scheduled_start: '2026-12-10T15:00:00.000Z' } }),
          money,
          fmt.date,
        ),
      ).toBe('Pedido programado — fecha:2026-12-10T15:00:00.000Z');
      expect(orderEventCategory(evt({ event_type: 'order_scheduled' }))).toBe('state');
    });

    it('la devolución dice qué se decidió con cada producto y sale en «Ítems» (QUI-1402)', () => {
      const decided = evt({
        event_type: 'return_decided',
        payload: {
          reason: 'Llegó dañado',
          lines: [
            { product_name: 'Camisa', quantity: 1, decision: 'replace', replacement_status: 'delivered' },
            { product_name: 'Gorra', quantity: 2, decision: 'replace', replacement_status: 'pending' },
            { product_name: 'Bolso', quantity: 1, decision: 'customer_assumes', replacement_status: null },
          ],
        },
      });
      expect(orderEventLabel(decided, money)).toBe(
        'Devolución registrada — 1 × Camisa: se repuso, 2 × Gorra: por reponer, 1 × Bolso: lo asumió el cliente',
      );
      expect(orderEventReason(decided)).toBe('Llegó dañado');
      const delivered = evt({
        event_type: 'replacement_delivered', payload: { product_name: 'Gorra', quantity: 2 },
      });
      expect(orderEventLabel(delivered, money)).toBe('Reposición entregada — 2 × Gorra');
      for (const event_type of ['return_decided', 'replacement_delivered', 'replacement_cancelled'] as const) {
        expect(orderEventCategory(evt({ event_type }))).toBe('items');
      }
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

    it('QUI-1333: la cancelación parcial dice cuántas de cuántas; la entera conserva su título', () => {
      expect(
        auditEventLabel(
          evt({
            event_type: 'item_cancelled',
            payload: {
              reason: 'Eran 2', partial: true, product_name: 'Bandeja paisa',
              quantity_before: 4, quantity_cancelled: 2, quantity_after: 2,
            },
          }),
          orderStateLabel,
        ),
      ).toBe('Ítem cancelado parcialmente — 2 de 4 × Bandeja paisa (quedan 2)');
      expect(
        auditEventLabel(evt({ event_type: 'item_cancelled', payload: { reason: 'Cliente se fue' } }), orderStateLabel),
      ).toBeNull();
    });

    it('QUI-1378: lo aclarado dice producto, resultado y nota', () => {
      const label = (payload: object) =>
        auditEventLabel(evt({ event_type: 'item_outcome_explained', payload: payload as never }), orderStateLabel);
      expect(label({ product_name: 'Hamburguesa', quantity: 1, outcome: 'lost', note: 'Se cayó' })).toBe(
        'Aclaró qué pasó con Hamburguesa — Se dio de baja o se perdió: Se cayó',
      );
      expect(label({ product_name: 'Jugo', outcome: 'returned', note: null })).toBe(
        'Aclaró qué pasó con Jugo — Volvió a inventario',
      );
    });

    it('los tipos previos conservan su título de siempre', () => {
      expect(auditEventLabel(evt({ event_type: 'payment_registered' }), orderStateLabel)).toBeNull();
      expect(orderEventLabel(evt({ event_type: 'customer_changed' }), money)).toBe('Cliente cambiado');
      expect(
        orderEventLabel(
          evt({
            event_type: 'seller_changed',
            payload: { from_label: 'Juan Paz', to_label: 'Ana Ruiz' },
          }),
          money,
        ),
      ).toBe('Vendedor cambiado de Juan Paz a Ana Ruiz');
      expect(
        orderEventLabel(
          evt({ event_type: 'seller_changed', payload: { to_label: 'Ana Ruiz' } }),
          money,
        ),
      ).toBe('Vendedor asignado: Ana Ruiz');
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

    it('referencias (#id) con su nombre legible congelado; sin nombre cae a #id', () => {
      const changes = orderEventChanges(
        evt({
          payload: {
            changes: [
              {
                field: 'shipping_address_id', from: 1, to: 2,
                from_label: 'Calle 10 # 5-20, Bogotá', to_label: 'Cra 7 # 1-2, Cali',
              },
              { field: 'shipping_method_id', from: 4, to: 5, from_label: 'Domicilio propio', to_label: 'Rappi' },
              { field: 'tip_waiter_id', from: null, to: 8, to_label: 'Pedro Mesero' },
              { field: 'claimed_by_carrier_user_id', from: 3, to: 9, from_label: null, to_label: 'Moto Uno' },
            ],
          },
        }),
        fmt,
      );
      expect(changes.map((c) => [c.label, c.from, c.to])).toEqual([
        ['Dirección de envío', 'Calle 10 # 5-20, Bogotá', 'Cra 7 # 1-2, Cali'],
        ['Método de envío', 'Domicilio propio', 'Rappi'],
        ['Mesero de la propina', 'vacío', 'Pedro Mesero'],
        ['Repartidor', '#3', 'Moto Uno'],
      ]);
    });

    it('en un ítem, la nota se llama «Nota del ítem» y la variante muestra su nombre', () => {
      const changes = orderEventChanges(
        evt({
          event_type: 'item_updated',
          payload: {
            changes: [
              { field: 'notes', from: null, to: 'Sin cebolla' },
              { field: 'product_variant_id', from: 11, to: 12, from_label: 'Talla M', to_label: 'Talla L' },
            ],
          },
        }),
        fmt,
      );
      expect(changes.map((c) => [c.label, c.from, c.to])).toEqual([
        ['Nota del ítem', 'vacío', 'Sin cebolla'],
        ['Variante', 'Talla M', 'Talla L'],
      ]);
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
      expect(orderEventCategory(evt({ event_type: 'credit_debt_reduced' }))).toBe('payments');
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
  describe('QUI-1357 — precio de un ítem cambiado a mano', () => {
    const money = (a: number | string | null | undefined) => `$${a}`;
    const changed = (previous_price: number | null) =>
      evt({
        event_type: 'item_price_overridden',
        amount: 25000,
        payload: { product_name: 'Corte', previous_price, reason: 'Cliente frecuente' },
      });

    it('título con producto y valores; el motivo sale aparte; filtro «Ítems»', () => {
      expect(orderEventLabel(changed(30000), money)).toBe(
        'Precio modificado — Corte: $25000 (antes $30000)',
      );
      expect(orderEventReason(changed(30000))).toBe('Cliente frecuente');
      expect(matchesOrderHistoryFilter(changed(30000), 'items')).toBeTrue();
    });

    it('sin precio anterior guardado no lo inventa', () => {
      expect(orderEventLabel(changed(null), money)).toBe('Precio modificado — Corte: $25000');
    });
  });

  describe('pos-envio-flujo — precio de envío puesto a mano', () => {
    const money = (a: number | string | null | undefined) => `$${a}`;
    const override = (payload: Record<string, unknown>) =>
      evt({ event_type: 'shipping_price_overridden', amount: 5000, payload });

    it('título con valor cobrado y valor calculado por el servidor', () => {
      expect(
        orderEventLabel(
          override({ charged_cost: 5000, calculated_cost: 8500, reason: 'cashier_override' }),
          money,
        ),
      ).toBe('Precio de envío puesto a mano: $5000 (calculado $8500)');
    });

    it('sin cotización dice «sin cálculo disponible»', () => {
      expect(
        shippingOverrideEventLabel(
          override({ charged_cost: 7000, calculated_cost: null, reason: 'quote_unavailable' }),
          money,
        ),
      ).toBe('Precio de envío puesto a mano: $7000 (sin cálculo disponible)');
    });

    // P2-2 r2 — una diferencia con el recálculo sin precio escrito no se
    // rotula «puesto a mano».
    it('diferencia con el recálculo (cost_mismatch) no dice «puesto a mano»', () => {
      expect(
        shippingOverrideEventLabel(
          override({ charged_cost: 9000, calculated_cost: 9200, reason: 'cost_mismatch' }),
          money,
        ),
      ).toBe('Precio de envío distinto del recalculado: $9000 (calculado $9200)');
    });

    it('va en el filtro «Ediciones» y no muestra el código interno como motivo', () => {
      const e = override({ reason: 'cashier_override' });
      expect(orderEventCategory(e)).toBe('edits');
      expect(orderEventReason(e)).toBeNull();
    });

    it('otros eventos conservan su motivo (no regresión)', () => {
      expect(
        orderEventReason(evt({ event_type: 'state_forced', payload: { reason: 'Cliente canceló' } })),
      ).toBe('Cliente canceló');
    });
  });
});
