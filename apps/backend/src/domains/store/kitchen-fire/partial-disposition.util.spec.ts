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
      audit_logs: {
        findMany: jest.fn().mockResolvedValue([
          { metadata: { leaves: [{ product_id: 501, product_variant_id: null, quantity: 200 }] } },
        ]),
      },
    };
    const service = Object.create(KitchenFireService.prototype) as KitchenFireService;
    const rows = await service.findTicketConsumedLeaves(tx, 70, 200);
    expect(rows.map((r) => [r.product_id, r.quantity_change])).toEqual([[501, -200], [502, -4]]);
    expect(tx.audit_logs.findMany).toHaveBeenCalledWith({
      where: {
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

  it('4 → 2: importes de línea a la mitad, reserva de 2 unidades', () => {
    expect(splitLineForPartialCancel(line, 2)).toEqual({
      keepUnits: 2,
      newTotalPrice: 50000,
      newDiscount: 2000,
      newStockUnits: null,
      releaseStockUnits: 2,
      newTaxRows: [{ id: 1, tax_amount: 9500 }, { id: 2, tax_amount: 4000 }],
    });
  });

  it('redondea a centavos lo que se queda (3 → 1)', () => {
    const s = splitLineForPartialCancel({ quantity: 3, total_price: 10000, order_item_taxes: [{ id: 1, tax_amount: 1900 }] }, 2);
    expect(s.newTotalPrice).toBe(3333.33);
    expect(s.newTaxRows[0].tax_amount).toBe(633.33);
    expect(s.newDiscount).toBeNull();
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
});
