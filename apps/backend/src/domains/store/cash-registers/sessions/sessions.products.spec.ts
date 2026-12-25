import { NotFoundException } from '@nestjs/common';
import { SessionsService } from './sessions.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { MovementsService } from '../movements/movements.service';
import { AIEngineService } from '../../../../ai-engine/ai-engine.service';
import { SettingsService } from '../../settings/settings.service';
import { RequestContextService } from '@common/context/request-context.service';
import { computeSessionProductSales } from '../../analytics/services/session-product-sales.calculator';

jest.mock('../../workflows/engine/workflow-trigger.outbox', () => ({
  recordTriggerEvent: jest.fn().mockResolvedValue(false),
}));
jest.mock('../../analytics/services/session-product-sales.calculator', () => {
  const actual = jest.requireActual('../../analytics/services/session-product-sales.calculator');
  return { ...actual, computeSessionProductSales: jest.fn() };
});

/**
 * QUI-1288 — «Productos vendidos» de la sesión: misma tienda, mismos permisos
 * y compuerta del cierre, y el resumen del cierre impreso solo con la opción.
 */
const STORE_ID = 10;
const SESSION_ID = 77;

const ROW = (name: string, qty: number, amount: number, sku: string) => ({
  row_key: name,
  product_id: 1,
  product_variant_id: null,
  product_name: name,
  variant_name: null,
  sku,
  unit: null,
  sold_quantity: qty,
  returned_quantity: 0,
  net_quantity: qty,
  gross_amount: amount,
  discount_amount: 0,
  tax_amount: 0,
  net_amount: amount,
  sold_amount: amount,
  returned_amount: 0,
});

const RESULT = {
  rows: [ROW('Café', 3, 9000, 'CAF'), ROW('Pan', 4, 8000, 'PAN')],
  totals: {
    sold_quantity: 7,
    returned_quantity: 0,
    net_quantity: 7,
    gross_amount: 17000,
    discount_amount: 0,
    tax_amount: 0,
    net_amount: 17000,
    sold_amount: 17000,
    returned_amount: 0,
  },
  orders_count: 3,
  reconciliation: {
    close_sales_amount: 17000,
    products_sold_amount: 17000,
    difference: 0,
    matches: true,
    causes: [],
  },
};

describe('SessionsService — productos vendidos por sesión (QUI-1288)', () => {
  let service: SessionsService;
  let prismaMock: any;
  let settings: { getSettings: jest.Mock; getStoreCurrency: jest.Mock };
  const raw = { $queryRaw: jest.fn() };

  const closedSession = {
    id: SESSION_ID,
    store_id: STORE_ID,
    status: 'closed',
    opened_by: 5,
    closed_by: 5,
    opened_at: new Date('2026-12-17T13:00:00Z'),
    closed_at: new Date('2026-12-17T23:00:00Z'),
    opening_amount: 0,
    summary: null,
    closing_notes: null,
    expected_closing_amount: 0,
    actual_closing_amount: 0,
    difference: 0,
    register: { id: 1, name: 'Caja 1', code: 'C1' },
  };

  beforeEach(() => {
    jest.clearAllMocks();
    (computeSessionProductSales as jest.Mock).mockResolvedValue(RESULT);
    prismaMock = {
      cash_register_sessions: { findFirst: jest.fn() },
      cash_register_movements: { findMany: jest.fn().mockResolvedValue([]) },
      users: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ id: 5, first_name: 'Ana', last_name: 'Ruiz' }]),
      },
      orders: { findMany: jest.fn().mockResolvedValue([]) },
      refunds: { findMany: jest.fn().mockResolvedValue([]) },
      order_promotions: { findMany: jest.fn().mockResolvedValue([]) },
      coupon_uses: { findMany: jest.fn().mockResolvedValue([]) },
      store_settings: { findUnique: jest.fn().mockResolvedValue(null) },
      withoutScope: jest.fn(() => raw),
    };
    settings = {
      getStoreCurrency: jest.fn().mockResolvedValue('COP'),
      getSettings: jest.fn().mockResolvedValue({ pos: { cash_register: {} } }),
    };
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      store_id: STORE_ID,
      organization_id: 6,
      user_id: 5,
      is_super_admin: false,
    } as any);
    service = new SessionsService(
      prismaMock as unknown as StorePrismaService,
      {} as unknown as MovementsService,
      { emit: jest.fn() } as any,
      {} as unknown as AIEngineService,
      settings as unknown as SettingsService,
    );
  });

  it('busca la sesión en la tienda del contexto y calcula con ese store_id', async () => {
    prismaMock.cash_register_sessions.findFirst.mockResolvedValue(closedSession);
    const res = await service.getSessionProducts(SESSION_ID);
    expect(prismaMock.cash_register_sessions.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: SESSION_ID, store_id: STORE_ID } }),
    );
    expect(computeSessionProductSales).toHaveBeenCalledWith(raw, {
      store_id: STORE_ID,
      session_ids: [SESSION_ID],
    });
    expect(res.rows.map((r) => r.product_name)).toEqual(['Café', 'Pan']);
    expect(res.totals.net_amount).toBe(17000);
  });

  it('una sesión de otra tienda no se ve (404) y no se calcula nada', async () => {
    prismaMock.cash_register_sessions.findFirst.mockResolvedValue(null);
    await expect(service.getSessionProducts(999)).rejects.toBeInstanceOf(NotFoundException);
    expect(computeSessionProductSales).not.toHaveBeenCalled();
  });

  it('con cierre ciego, una caja abierta no muestra productos (misma compuerta del cierre)', async () => {
    prismaMock.cash_register_sessions.findFirst.mockResolvedValue({ ...closedSession, status: 'open' });
    prismaMock.store_settings.findUnique.mockResolvedValue({
      settings: { pos: { cash_register: { blind_close: true } } },
    });
    await expect(service.getSessionProducts(SESSION_ID)).rejects.toMatchObject({
      errorCode: 'CASH_SESSION_BLIND_CLOSE_001',
    });
    expect(computeSessionProductSales).not.toHaveBeenCalled();
  });

  it('búsqueda y orden: filas visibles con sus totales, totales de la sesión intactos', async () => {
    prismaMock.cash_register_sessions.findFirst.mockResolvedValue(closedSession);
    const res = await service.getSessionProducts(SESSION_ID, { search: 'pan', sort: 'quantity_desc' });
    expect(res.rows.map((r) => r.product_name)).toEqual(['Pan']);
    expect(res.visible_totals.net_amount).toBe(8000);
    expect(res.totals.net_amount).toBe(17000);
  });

  it('el cierre sin la opción no cambia (sin products_sold ni cálculo)', async () => {
    prismaMock.cash_register_sessions.findFirst.mockResolvedValue(closedSession);
    const report = await service.getCloseReport(SESSION_ID);
    expect(report.session).toMatchObject({
      opened_by: { id: 5, name: 'Ana Ruiz' },
      closed_by: { id: 5, name: 'Ana Ruiz' },
    });
    expect(report).not.toHaveProperty('products_sold');
    expect(computeSessionProductSales).not.toHaveBeenCalled();
    // Lectura liviana de la opción, sin el getSettings completo.
    expect(prismaMock.store_settings.findUnique).toHaveBeenCalledWith({
      where: { store_id: STORE_ID },
      select: { settings: true },
    });
    expect(settings.getSettings).not.toHaveBeenCalled();
  });

  it('con «Incluir productos vendidos en el cierre» el reporte trae el resumen', async () => {
    prismaMock.cash_register_sessions.findFirst.mockResolvedValue(closedSession);
    prismaMock.store_settings.findUnique.mockResolvedValue({
      settings: { pos: { cash_register: { include_products_in_close: true } } },
    });
    const report = await service.getCloseReport(SESSION_ID);
    expect(report.products_sold).toEqual({
      rows: [
        { name: 'Café', unit: null, net_quantity: 3, net_amount: 9000 },
        { name: 'Pan', unit: null, net_quantity: 4, net_amount: 8000 },
      ],
      totals: { net_quantity: 7, net_amount: 17000 },
    });
    expect(computeSessionProductSales).toHaveBeenCalledWith(raw, {
      store_id: STORE_ID,
      session_ids: [SESSION_ID],
    });
  });

  // QUI-1378 — «Canceladas y devueltas» es informativo.
  describe('canceladas y devueltas', () => {
    const withReversals = (closeBlock: jest.Mock) =>
      new SessionsService(
        prismaMock as unknown as StorePrismaService,
        {} as unknown as MovementsService,
        { emit: jest.fn() } as any,
        {} as unknown as AIEngineService,
        settings as unknown as SettingsService,
        { closeBlock } as any,
      );

    beforeEach(() => {
      prismaMock.cash_register_sessions.findFirst.mockResolvedValue({ ...closedSession, opening_amount: 50000 });
      prismaMock.cash_register_movements.findMany.mockResolvedValue([
        { id: 1, type: 'sale', amount: 20000, payment_method: 'cash', order_id: 1, session_id: SESSION_ID, created_at: new Date('2026-12-17T14:00:00Z') },
        { id: 2, type: 'refund', amount: 8000, payment_method: 'cash', reference: 'refund:9', order_id: 1, session_id: SESSION_ID, created_at: new Date('2026-12-17T15:00:00Z') },
      ]);
    });

    it('con el bloque, ninguna otra cifra del cierre cambia ni un peso', async () => {
      const { generated_at: _a, ...before } = await service.getCloseReport(SESSION_ID);
      const block = { cancellations: { count: 1, total: 99999, tax: 0 } };
      const closeBlock = jest.fn().mockResolvedValue({ reversals: block });
      const { generated_at: _b, reversals, ...after } =
        await withReversals(closeBlock).getCloseReport(SESSION_ID);
      expect(after).toEqual(before);
      expect(after.cash_breakdown.expected).toBe(62000); // 50.000 + 20.000 − 8.000
      expect(reversals).toBe(block);
      // It gets the refunds of the session, read as the cash count reads them.
      expect(closeBlock.mock.calls[0][1]).toEqual([
        { order_id: 1, reference: 'refund:9', amount: 8000, is_cash: true },
      ]);
    });

    it('sin nada cancelado ni devuelto el reporte es el de siempre', async () => {
      const report = await withReversals(jest.fn().mockResolvedValue({})).getCloseReport(SESSION_ID);
      expect(report).not.toHaveProperty('reversals');
    });

    it('en cierre a ciegas, con la caja abierta, ni siquiera se calcula', async () => {
      prismaMock.cash_register_sessions.findFirst.mockResolvedValue({ ...closedSession, status: 'open' });
      prismaMock.store_settings.findUnique.mockResolvedValue({
        settings: { pos: { cash_register: { blind_close: true } } },
      });
      const closeBlock = jest.fn();
      await expect(withReversals(closeBlock).getCloseReport(SESSION_ID)).rejects.toMatchObject({
        errorCode: 'CASH_SESSION_BLIND_CLOSE_001',
      });
      expect(closeBlock).not.toHaveBeenCalled();
    });
  });
});
