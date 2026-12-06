import { Prisma } from '@prisma/client';
import {
  diffOrderItems,
  diffOrderSnapshots,
  humanizeInternalNotes,
  ORDER_AUDIT_FIELDS,
  ORDER_AUDIT_SELECT,
  ORDER_ITEM_AUDIT_FIELDS,
  toOrderAuditSnapshot,
} from './order-audit-diff.util';

const item = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  product_id: 10,
  product_name: 'Hamburguesa',
  variant_attributes: null,
  product_variant_id: null,
  quantity: 1,
  unit_price: new Prisma.Decimal('15000.00'),
  discount_amount: new Prisma.Decimal('0'),
  tax_amount_item: new Prisma.Decimal('0'),
  total_price: new Prisma.Decimal('15000.00'),
  notes: null,
  ...overrides,
});

const orderRow = (overrides: Record<string, unknown> = {}) => ({
  customer_alias: null,
  notes: null,
  internal_notes: null,
  currency: 'COP',
  subtotal_amount: new Prisma.Decimal('15000'),
  discount_amount: new Prisma.Decimal('0'),
  tax_amount: new Prisma.Decimal('0'),
  shipping_cost: new Prisma.Decimal('0'),
  shipping_tax_amount: new Prisma.Decimal('0'),
  tip_amount: null,
  grand_total: new Prisma.Decimal('15000'),
  coupon_code: null,
  delivery_type: 'pickup',
  shipping_method_id: null,
  shipping_rate_id: null,
  shipping_address_id: null,
  billing_address_id: null,
  payment_form: null,
  credit_type: null,
  tip_waiter_id: null,
  estimated_ready_at: null,
  estimated_delivered_at: null,
  claimed_by_carrier_user_id: null,
  order_items: [item()],
  ...overrides,
});

describe('order-audit-diff.util', () => {
  it('el select de Prisma pide exactamente los campos auditados', () => {
    const { order_items, ...orderSelect } = ORDER_AUDIT_SELECT;
    expect(Object.keys(orderSelect).sort()).toEqual([...ORDER_AUDIT_FIELDS].sort());
    for (const field of ORDER_ITEM_AUDIT_FIELDS) {
      expect(order_items.select).toHaveProperty(field, true);
    }
  });

  describe('humanizeInternalNotes', () => {
    it('devuelve el texto plano tal cual', () => {
      expect(humanizeInternalNotes('Cliente pide factura')).toBe('Cliente pide factura');
    });

    it('extrae solo la nota del sobre de metadata del flujo', () => {
      const envelope = JSON.stringify({
        _flow_metadata: { forced_transition: { from: 'created', to: 'finished' } },
        notes: 'Entregar en portería',
      });
      expect(humanizeInternalNotes(envelope)).toBe('Entregar en portería');
    });

    it('un sobre sin nota cuenta como vacío', () => {
      expect(humanizeInternalNotes(JSON.stringify({ _flow_metadata: {}, notes: '' }))).toBeNull();
      expect(humanizeInternalNotes(null)).toBeNull();
    });
  });

  describe('diffOrderSnapshots', () => {
    it('sin cambios no reporta nada', () => {
      const before = toOrderAuditSnapshot(orderRow());
      const after = toOrderAuditSnapshot(orderRow());
      const diff = diffOrderSnapshots(before, after);
      expect(diff.changes).toEqual([]);
      expect(diff.items).toEqual({ added: [], removed: [], updated: [] });
    });

    it('editar notas internas reporta valor anterior y nuevo legibles', () => {
      const before = toOrderAuditSnapshot(
        orderRow({
          internal_notes: JSON.stringify({ _flow_metadata: { x: 1 }, notes: 'Nota vieja' }),
        }),
      );
      const after = toOrderAuditSnapshot(orderRow({ internal_notes: 'Nota nueva' }));
      expect(diffOrderSnapshots(before, after).changes).toEqual([
        { field: 'internal_notes', from: 'Nota vieja', to: 'Nota nueva' },
      ]);
    });

    it('un cambio solo de metadata del flujo NO es edición de notas', () => {
      const before = toOrderAuditSnapshot(
        orderRow({ internal_notes: JSON.stringify({ _flow_metadata: { a: 1 }, notes: 'X' }) }),
      );
      const after = toOrderAuditSnapshot(
        orderRow({ internal_notes: JSON.stringify({ _flow_metadata: { a: 2 }, notes: 'X' }) }),
      );
      expect(diffOrderSnapshots(before, after).changes).toEqual([]);
    });

    it('totales: compara decimales como números (sin ruido por formato)', () => {
      const before = toOrderAuditSnapshot(orderRow({ grand_total: new Prisma.Decimal('15000.00') }));
      const after = toOrderAuditSnapshot(orderRow({ grand_total: new Prisma.Decimal('18000') }));
      expect(diffOrderSnapshots(before, after).changes).toEqual([
        { field: 'grand_total', from: 15000, to: 18000 },
      ]);
    });
  });

  describe('diffOrderItems', () => {
    const snap = (items: Record<string, unknown>[]) =>
      toOrderAuditSnapshot(orderRow({ order_items: items })).items;

    it('cambio de cantidad y precio en el mismo ítem', () => {
      const diff = diffOrderItems(
        snap([item()]),
        snap([item({ quantity: 3, unit_price: new Prisma.Decimal('14000'), total_price: new Prisma.Decimal('42000') })]),
      );
      expect(diff.added).toEqual([]);
      expect(diff.removed).toEqual([]);
      expect(diff.updated).toHaveLength(1);
      expect(diff.updated[0].changes).toEqual([
        { field: 'quantity', from: 1, to: 3 },
        { field: 'unit_price', from: 15000, to: 14000 },
        { field: 'total_price', from: 15000, to: 42000 },
      ]);
    });

    it('ítem agregado y quitado', () => {
      const diff = diffOrderItems(
        snap([item(), item({ id: 2, product_id: 20, product_name: 'Gaseosa' })]),
        snap([item(), item({ id: 3, product_id: 30, product_name: 'Papas' })]),
      );
      expect(diff.removed.map((i) => i.product_name)).toEqual(['Gaseosa']);
      expect(diff.added.map((i) => i.product_name)).toEqual(['Papas']);
      expect(diff.updated).toEqual([]);
    });

    it('un editor que borra y recrea líneas no se ve como baja + alta', () => {
      const diff = diffOrderItems(
        snap([item({ id: 1 })]),
        snap([item({ id: 99, quantity: 2, total_price: new Prisma.Decimal('30000') })]),
      );
      expect(diff.added).toEqual([]);
      expect(diff.removed).toEqual([]);
      expect(diff.updated[0].changes.map((c) => c.field)).toEqual(['quantity', 'total_price']);
      expect(diff.updated[0].after.id).toBe(99);
    });
  });
});
