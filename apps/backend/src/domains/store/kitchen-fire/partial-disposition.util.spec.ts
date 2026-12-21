import { KitchenFireService } from './kitchen-fire.service';
import {
  PARTIAL_DISPOSITION_ACTION,
  disposedLeavesFromAudits,
  netConsumedOfPartialDispositions,
  proportionalPartialLeaves,
} from './partial-disposition.util';
import {
  partialCancelBlockReason,
  splitLineForPartialCancel,
} from '../orders/order-flow/utils/partial-cancel.util';

const rice = { product_id: 501, product_variant_id: null, quantity_change: -400, unit_cost: 10, total_cost: 4000 };
const chicken = { product_id: 502, product_variant_id: null, quantity_change: -4, unit_cost: 5000, total_cost: 20000 };

describe('QUI-1333 — disposición parcial de insumos', () => {
  it('proporción de lo consumido, con costo histórico', () => {
    expect(proportionalPartialLeaves([rice, chicken], 2, 4)).toEqual([
      { product_id: 501, product_variant_id: null, quantity: 200, unit_cost: 10, total_cost: 2000, unknown_cost: false },
      { product_id: 502, product_variant_id: null, quantity: 2, unit_cost: 5000, total_cost: 10000, unknown_cost: false },
    ]);
  });

  it('redondea a unidades de stock enteras y omite lo que da 0', () => {
    const salt = { product_id: 503, product_variant_id: null, quantity_change: -1, unit_cost: 1, total_cost: 1 };
    expect(proportionalPartialLeaves([salt], 1, 4)).toEqual([]);
    expect(proportionalPartialLeaves([{ ...rice, quantity_change: -10 }], 1, 3)[0].quantity).toBe(3);
  });

  it('r3 MINOR-1 · redondea hacia abajo: no devuelve lo que consumieron los platos que siguen vivos', () => {
    const salsa = { product_id: 504, product_variant_id: null, quantity_change: -1, unit_cost: 800, total_cost: 800 };
    // 1 insumo para 2 platos: cancelar 1 no devuelve nada (antes round(0.5) = 1).
    expect(proportionalPartialLeaves([salsa], 1, 2)).toEqual([]);
    // 1 insumo para 3 platos: cancelar 2 tampoco (antes round(0.67) = 1).
    expect(proportionalPartialLeaves([salsa], 2, 3)).toEqual([]);
    // 3 para 3: cancelar 2 devuelve exactamente 2 (sin deriva de coma flotante).
    expect(proportionalPartialLeaves([{ ...salsa, quantity_change: -3 }], 2, 3)[0].quantity).toBe(2);
    // La cancelación final (todas las vivas) se lleva el resto.
    expect(proportionalPartialLeaves([salsa], 2, 2)[0].quantity).toBe(1);
  });

  it('descuenta lo ya dispuesto: la suma de las partes converge a lo consumido', () => {
    const audits = [
      { metadata: { leaves: [{ product_id: 501, product_variant_id: null, quantity: 200 }, { product_id: 502, quantity: 2 }] } },
      { metadata: { leaves: [{ product_id: 501, product_variant_id: null, quantity: 100 }] } },
      { metadata: { leaves: 'basura' } },
      { metadata: null },
    ];
    const net = netConsumedOfPartialDispositions([rice, chicken], disposedLeavesFromAudits(audits));
    expect(net.map((r) => [r.product_id, r.quantity_change, r.total_cost])).toEqual([
      [501, -100, 1000],
      [502, -2, 10000],
    ]);
  });

  it('una fila agotada desaparece; las variantes no se mezclan', () => {
    const v1 = { ...chicken, product_variant_id: 7 };
    const net = netConsumedOfPartialDispositions(
      [chicken, v1],
      [{ product_id: 502, product_variant_id: null, quantity: 4 }],
    );
    expect(net).toEqual([v1]);
  });

  it('findTicketConsumedLeaves descuenta las disposiciones parciales de ESE ticket', async () => {
    const tx: any = {
      kitchen_tickets: { findFirst: jest.fn().mockResolvedValue({ fired_at: new Date('2026-12-21T12:00:00Z') }) },
      kitchen_ticket_items: { findMany: jest.fn().mockResolvedValue([]) },
      inventory_transactions: { findMany: jest.fn().mockResolvedValue([rice, chicken]) },
      order_items: { findFirst: jest.fn().mockResolvedValue({ order_id: 100 }) },
      audit_logs: {
        findMany: jest.fn().mockResolvedValue([
          { metadata: { leaves: [{ product_id: 501, product_variant_id: null, quantity: 200 }] } },
        ]),
      },
    };
    const service = Object.create(KitchenFireService.prototype) as KitchenFireService;
    const rows = await service.findTicketConsumedLeaves(tx, 70, 200);
    expect(rows.map((r) => [r.product_id, r.quantity_change])).toEqual([[501, -200], [502, -4]]);
    // r3 MAJOR-2 — acotado a la orden por el índice [resource, resource_id, created_at].
    expect(tx.audit_logs.findMany).toHaveBeenCalledWith({
      where: {
        resource: 'orders',
        resource_id: 100,
        action: PARTIAL_DISPOSITION_ACTION,
        AND: [
          { metadata: { path: ['order_item_id'], equals: 200 } },
          { metadata: { path: ['ticket_id'], equals: 70 } },
        ],
      },
      select: { metadata: true },
    });
  });
});

describe('QUI-1333 — reparto de la línea al cancelar unidades', () => {
  const line = {
    quantity: 4,
    total_price: 100000,
    discount_amount: 4000,
    stock_units_consumed: null,
    order_item_taxes: [{ id: 1, tax_amount: 19000 }, { id: 2, tax_amount: 8000 }],
  };

  it('4 → 2: base a la mitad, descuento propio absoluto (como el editor), impuesto sobre la base neta, reserva de 2 unidades', () => {
    // Sin unit_price: base = total × 2/4. El descuento de línea es un monto
    // absoluto con tope la nueva base (mismo `repriceLineForQuantity` del editor).
    expect(splitLineForPartialCancel(line, 2)).toEqual({
      keepUnits: 2,
      newTotalPrice: 50000,
      newDiscount: 4000,
      newStockUnits: null,
      releaseStockUnits: 2,
      // (50.000 − 4.000) × 0,19 y × 0,08
      newTaxRows: [{ id: 1, tax_amount: 8740 }, { id: 2, tax_amount: 3680 }],
      newTaxAmountItem: null,
    });
  });

  it('redondea a centavos lo que se queda (3 → 1)', () => {
    const s = splitLineForPartialCancel({ quantity: 3, total_price: 10000, order_item_taxes: [{ id: 1, tax_amount: 1900 }] }, 2);
    expect(s.newTotalPrice).toBe(3333.33);
    expect(s.newTaxRows[0].tax_amount).toBe(633.33);
    expect(s.newDiscount).toBeNull();
  });

  it('M2 · 3 → 2 → 1 con precio decimal e IVA 19 %: la línea cuadra con unit_price × unidades, sin deriva', () => {
    // 3 × $33,33 = $99,99; IVA 19 % = round2(99,99 × 0,19) = 19,00.
    let l = {
      quantity: 3,
      unit_price: 33.33,
      total_price: 99.99,
      order_item_taxes: [{ id: 1, tax_amount: 19.0, tax_rate: 0.19 }],
    };
    const s1 = splitLineForPartialCancel(l, 1);
    expect(s1.newTotalPrice).toBe(66.66);
    expect(s1.newTaxRows[0].tax_amount).toBe(12.67); // round2(66,66 × 0,19)
    l = { ...l, quantity: 2, total_price: s1.newTotalPrice, order_item_taxes: [{ id: 1, tax_amount: s1.newTaxRows[0].tax_amount, tax_rate: 0.19 }] };
    const s2 = splitLineForPartialCancel(l, 1);
    expect(s2.newTotalPrice).toBe(33.33);
    // Con `total × ratio` saldría 6,34 (12,67 / 2); lo que factura/NC calcula es 6,33.
    expect(s2.newTaxRows[0].tax_amount).toBe(6.33);
    expect(s2.newTaxRows[0].tax_amount).toBe(Math.round(33.33 * 0.19 * 100) / 100);
  });

  it('M2 · precio con centavos que no divide exacto (3 × $12.345,67): queda unit_price × 1', () => {
    const s = splitLineForPartialCancel(
      { quantity: 3, unit_price: 12345.67, total_price: 37037.01, order_item_taxes: [{ id: 1, tax_amount: 7037.03, tax_rate: 0.19 }] },
      2,
    );
    expect(s.newTotalPrice).toBe(12345.67);
    expect(s.newTaxRows[0].tax_amount).toBe(2345.68);
  });

  it('M2 · descuento propio absoluto (como el editor) e impuesto sobre la base neta', () => {
    const s = splitLineForPartialCancel(
      { quantity: 4, unit_price: 25000, total_price: 100000, discount_amount: 4000, order_item_taxes: [{ id: 1, tax_amount: 18240, tax_rate: 0.19 }] },
      1,
    );
    expect(s.newTotalPrice).toBe(75000);
    expect(s.newDiscount).toBe(4000);
    expect(s.newTaxRows[0].tax_amount).toBe(13490); // (75.000 − 4.000) × 0,19
  });

  it('M2 · el descuento propio no supera la nueva base', () => {
    const s = splitLineForPartialCancel(
      { quantity: 4, unit_price: 1000, total_price: 4000, discount_amount: 2500, order_item_taxes: [{ id: 1, tax_amount: 285, tax_rate: 0.19 }] },
      3,
    );
    expect(s.newTotalPrice).toBe(1000);
    expect(s.newDiscount).toBe(1000);
    expect(s.newTaxRows[0].tax_amount).toBe(0);
  });

  it('M3 · empaque 1 stock : 4 venta: el stock no baja a 0 con unidades vivas y la última cancelación libera el resto', () => {
    const s = splitLineForPartialCancel({ quantity: 4, total_price: 4, stock_units_consumed: 1 }, 3);
    expect(s.keepUnits).toBe(1);
    expect(s.newStockUnits).toBe(1);
    expect(s.releaseStockUnits).toBe(0);
  });

  it('M3 · libera consumido_antes − consumido_después en cada paso y converge al total', () => {
    // 2 de stock para 4 de venta: 4 → 3 → 1 y luego la línea entera.
    const a = splitLineForPartialCancel({ quantity: 4, total_price: 4, stock_units_consumed: 2 }, 1);
    expect(a.newStockUnits).toBe(2);
    expect(a.releaseStockUnits).toBe(0);
    const b = splitLineForPartialCancel({ quantity: 3, total_price: 3, stock_units_consumed: a.newStockUnits }, 2);
    expect(b.newStockUnits).toBe(1);
    expect(b.releaseStockUnits).toBe(1);
    // La cancelación completa libera `stock_units_consumed` (1): total liberado 2.
    expect(a.releaseStockUnits + b.releaseStockUnits + (b.newStockUnits ?? 0)).toBe(2);
  });

  it('rechaza cantidades fuera de 1..Q-1 (la línea entera va por el flujo de siempre)', () => {
    expect(() => splitLineForPartialCancel(line, 0)).toThrow();
    expect(() => splitLineForPartialCancel(line, 4)).toThrow();
    expect(() => splitLineForPartialCancel(line, 1.5)).toThrow();
  });

  it('bloqueos: peso, reembolsadas, adición por línea, plato sin comanda', () => {
    const ok = { quantity: 4, total_price: 1 };
    const ctx = { preparedFired: false, ticketId: null };
    expect(partialCancelBlockReason(ok, ctx)).toBeNull();
    expect(partialCancelBlockReason({ ...ok, weight: 0.5 }, ctx)).toMatch(/peso/);
    expect(partialCancelBlockReason({ ...ok, refunded_qty: 1 }, ctx)).toMatch(/reembolsadas/);
    expect(partialCancelBlockReason({ ...ok, order_item_options: [{ scope: 'per_line' }] }, ctx)).toMatch(/por línea/);
    expect(partialCancelBlockReason({ ...ok, order_item_options: [{ scope: 'per_unit' }] }, ctx)).toBeNull();
    expect(partialCancelBlockReason(ok, { preparedFired: true, ticketId: null })).toMatch(/comanda/);
  });

  it('r3 MAJOR-1 · bloqueo por promoción, cupón o descuento con dinero (línea u orden)', () => {
    const ok = { quantity: 4, total_price: 1 };
    const ctx = { preparedFired: false, ticketId: null };
    const promo = /promoción o descuento; la cancelación parcial no está disponible/;
    expect(partialCancelBlockReason(ok, { ...ctx, order: { discount_amount: '0.00', order_promotions: [] } })).toBeNull();
    expect(partialCancelBlockReason({ ...ok, discount_amount: '4000.00' }, ctx)).toMatch(promo);
    expect(partialCancelBlockReason(ok, { ...ctx, order: { discount_amount: '0.01' } })).toMatch(promo);
    expect(partialCancelBlockReason(ok, { ...ctx, order: { order_promotions: [{ discount_amount: '2500.00' }] } })).toMatch(promo);
    // r4 MINOR-1 — cupón o promoción de $0: no mueve dinero, no bloquea.
    expect(partialCancelBlockReason(ok, { ...ctx, order: { discount_amount: '0.00', order_promotions: [{ discount_amount: '0.00' }] } })).toBeNull();
  });
});
