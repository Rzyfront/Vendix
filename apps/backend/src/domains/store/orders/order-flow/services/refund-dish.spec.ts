import { BadRequestException, InternalServerErrorException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { RefundFlowService } from './refund-flow.service';
import { RefundCalculationService, REFUND_LEDGER_STATES } from './refund-calculation.service';
import { StorePrismaService } from 'src/prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { StockLevelManager } from '../../../inventory/shared/services/stock-level-manager.service';
import { SettingsService } from '../../../settings/settings.service';
import { SessionsService } from '../../../cash-registers/sessions/sessions.service';
import { MovementsService } from '../../../cash-registers/movements/movements.service';
import { SerialNumberEnforcementService } from '../../../inventory/serial-numbers/serial-number-enforcement.service';
import { InventorySerialNumbersService } from '../../../inventory/serial-numbers/inventory-serial-numbers.service';
import { WalletService } from '../../../wallet/wallet.service';
import { WalletBalanceService } from '../../../wallet/services/wallet-balance.service';
import { PaymentGatewayService } from '../../../payments/services/payment-gateway.service';
import { ManualRefundDeliveryService } from '../../../accounting/auto-entries/manual-refund-delivery.service';
import { KitchenFireService } from '../../../kitchen-fire/kitchen-fire.service';
import { AutoEntryService } from '../../../accounting/auto-entries/auto-entry.service';

/**
 * CP-REFUND-FLOW-REDESIGN paso 10 — gate de platos (paso 6).
 *
 * Disposición: disparado o no, el plato admite restock (reversa
 * sourcing-ledger a costo histórico de las hojas consumidas), write_off con
 * motivo (sin movimiento de stock) o no_return; KDS cancela en-tx con
 * SSE post-commit; cada reembolso asienta el costo de su parte (QUI-1419).
 *
 * Invariante anti-doble-descuento: la rama plato no toca
 * `inventory_consumed_at_fire` (el pago sigue saltando disparados igual).
 */
describe('RefundFlowService — gate de platos (paso 6, CP-REFUND-FLOW-REDESIGN)', () => {
  let service: RefundFlowService;
  let stockLevelManager: { updateStock: jest.Mock; getDefaultLocationForProduct: jest.Mock };
  let kitchenFire: { cancelTicketItemsForRefund: jest.Mock };

  const dishItem = (over: any = {}) => ({
    order_item_id: 11,
    product_name: 'Bandeja',
    quantity: 2,
    unit_price: 15000,
    gross_amount: 30000,
    discount_amount: 0,
    net_amount: 30000,
    tax_amount: 0,
    refund_amount: 30000,
    inventory_action: 'restock',
    reason: 'cliente devolvió',
    ...over,
  });

  /** Renglón del reembolso 999, que es el que corre en estas pruebas. */
  const refunded = (quantity: number, over: any = {}) => ({
    id: 70, refund_id: 999, quantity, inventory_action: 'restock', ...over,
  });

  const tx = (over: any = {}) => ({
    inventory_transactions: { findMany: jest.fn().mockResolvedValue([]) },
    refund_items: { findMany: jest.fn().mockResolvedValue([refunded(2)]) },
    inventory_cost_layers: { create: jest.fn().mockResolvedValue({ id: 1 }) },
    audit_logs: { create: jest.fn().mockResolvedValue({ id: 1 }) },
    ...over,
  });

  const postCommit = () => ({ cancelledTicketIds: [], updatedTicketIds: [], reclassJobs: [] });

  const input = (over: any = {}) => ({
    orderId: 1,
    storeId: 10,
    organizationId: 1,
    refundId: 999,
    orderReason: 'gate plato',
    item: dishItem(),
    line: { id: 11, order_id: 1, quantity: 2, product_id: 333, product_variant_id: null, addons_consumed_at: null },
    soldQuantity: 2,
    fired: false,
    userId: 7,
    postCommit: postCommit(),
    ...over,
  });

  const consumedLeaf = (over: any = {}) => ({
    product_id: 7,
    product_variant_id: null,
    quantity_change: -200,
    unit_cost: new Prisma.Decimal(50),
    total_cost: new Prisma.Decimal(-10000),
    ...over,
  });

  async function buildService(withKds = true) {
    stockLevelManager = {
      updateStock: jest.fn().mockResolvedValue(undefined),
      getDefaultLocationForProduct: jest.fn().mockResolvedValue(5),
    };
    kitchenFire = {
      cancelTicketItemsForRefund: jest.fn().mockResolvedValue({ cancelledTicketIds: [9], updatedTicketIds: [] }),
    };
    const providers: any[] = [
      RefundFlowService,
      { provide: EventEmitter2, useValue: { emit: jest.fn() } },
      { provide: RefundCalculationService, useValue: { calculate: jest.fn() } },
      { provide: StorePrismaService, useValue: {} },
      { provide: RequestContextService, useValue: {} },
      { provide: StockLevelManager, useValue: stockLevelManager },
      { provide: SettingsService, useValue: {} },
      { provide: SessionsService, useValue: { assertSessionForSales: jest.fn() } },
      { provide: MovementsService, useValue: {} },
      { provide: SerialNumberEnforcementService, useValue: {} },
      { provide: InventorySerialNumbersService, useValue: {} },
      { provide: WalletService, useValue: {} },
      { provide: WalletBalanceService, useValue: {} },
      { provide: PaymentGatewayService, useValue: {} },
      { provide: ManualRefundDeliveryService, useValue: {} },
      { provide: AutoEntryService, useValue: {} },
    ];
    if (withKds) providers.push({ provide: KitchenFireService, useValue: kitchenFire });
    const module: TestingModule = await Test.createTestingModule({ providers }).compile();
    service = module.get(RefundFlowService);
  }

  beforeEach(async () => {
    jest.clearAllMocks();
    await buildService(true);
  });

  const run = (t: any, i: any) =>
    (service as any).processDishRefundLine(t, i);

  describe('validación guiada por estado', () => {
    it('disparado + restock ⇒ revierte las hojas BOM del disparo (regla dueño 2026-09-28)', async () => {
      const t = tx({
        inventory_transactions: { findMany: jest.fn().mockResolvedValue([consumedLeaf()]) },
        refund_items: { findMany: jest.fn().mockResolvedValue([refunded(2)]) },
      });
      const i = input({ fired: true });

      await run(t, i);

      expect(stockLevelManager.updateStock).toHaveBeenCalledWith(
        expect.objectContaining({
          product_id: 7,
          location_id: 5,
          quantity_change: 200,
          movement_type: 'return',
          movement_unit_cost: 50,
          source_module: 'dish_refund',
        }),
        t,
      );
      expect(t.inventory_cost_layers.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          product_id: 7,
          quantity_remaining: 200,
          unit_cost: new Prisma.Decimal(50),
        }),
      });
      expect(t.audit_logs.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          metadata: expect.objectContaining({ destination: 'reuse', fired: true }),
        }),
      });
      expect(i.postCommit.reclassJobs).toEqual([
        expect.objectContaining({ order_item_id: 11, disposition: 'reuse', total_cost: 10000 }),
      ]);
    });

    it('write_off sin motivo ⇒ 400 (ni línea ni orden aportan razón)', async () => {
      const i = input({
        fired: true,
        orderReason: '   ',
        item: dishItem({ inventory_action: 'write_off', reason: '' }),
      });

      await expect(run(tx(), i)).rejects.toThrow(/motivo/);
      expect(kitchenFire.cancelTicketItemsForRefund).not.toHaveBeenCalled();
    });

    it('write_off acepta el motivo de la orden cuando la línea no trae', async () => {
      const t = tx();
      const i = input({
        fired: true,
        item: dishItem({ inventory_action: 'write_off', reason: undefined }),
      });

      await run(t, i);

      expect(t.audit_logs.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          metadata: expect.objectContaining({ reason: 'gate plato', destination: 'waste' }),
        }),
      });
    });

    it('sin KitchenFireService falla FUERTE en-tx (nunca salta el KDS en silencio)', async () => {
      await buildService(false);

      await expect(run(tx(), input())).rejects.toBeInstanceOf(InternalServerErrorException);
    });
  });

  it('QUI-1402 — lo que ya volvió por una decisión cuenta: cierra la línea y no reclasifica dos veces', async () => {
    const t = tx({
      inventory_transactions: { findMany: jest.fn().mockResolvedValue([consumedLeaf()]) },
      refund_items: { findMany: jest.fn().mockResolvedValue([refunded(1)]) },
      order_return_decisions: {
        findMany: jest.fn().mockResolvedValue([{
          id: 1, decision: 'customer_assumes', quantity: 1, inventory_action: 'restock',
          replacement_status: null, created_at: new Date(), replacement_at: null,
        }]),
      },
    });
    const i = input({ fired: true, item: dishItem({ quantity: 1 }) });

    await run(t, i);

    expect(stockLevelManager.updateStock).toHaveBeenCalledTimes(1);
    expect(stockLevelManager.updateStock).toHaveBeenCalledWith(
      expect.objectContaining({ product_id: 7, quantity_change: 100 }), t,
    );
    expect(i.postCommit.reclassJobs).toEqual([
      expect.objectContaining({ order_item_id: 11, disposition: 'reuse', total_cost: 5000 }),
    ]);
  });

  it('QUI-1419 — un plato repuesto vuelve al costo de su reposición, no al de la venta', async () => {
    // La venta gastó $10.000 en 2 platos; reponer uno costó $8.000.
    const replaced_at = new Date('2026-12-02');
    const t = tx({
      inventory_transactions: {
        findMany: jest.fn(async ({ where }: any) =>
          where.order_item_id === null
            ? [{ quantity_change: -100, total_cost: 8000 }]
            : [consumedLeaf()],
        ),
      },
      refund_items: {
        findMany: jest.fn().mockResolvedValue([
          refunded(2, { created_at: new Date('2026-12-03') }),
        ]),
      },
      orders: { findFirst: jest.fn().mockResolvedValue({ order_number: 'V-1' }) },
      dispatch_notes: { findMany: jest.fn().mockResolvedValue([]) },
      order_return_decisions: {
        findMany: jest.fn().mockResolvedValue([{
          id: 5, order_item_id: 11, decision: 'replace', quantity: 1, inventory_action: 'write_off',
          replacement_status: 'delivered', created_at: replaced_at, replacement_at: replaced_at,
        }]),
      },
    });
    const i = input({ fired: true });

    await run(t, i);

    // Uno de $8.000 y uno de $5.000: $65 el gramo.
    expect(stockLevelManager.updateStock).toHaveBeenCalledWith(
      expect.objectContaining({ product_id: 7, quantity_change: 200, movement_unit_cost: 65 }), t,
    );
    expect(i.postCommit.reclassJobs).toEqual([
      expect.objectContaining({
        disposition: 'reuse', total_cost: 13000,
        cost_exits: [{ order_item_id: 11, cost: 5000 }, { decision_id: 5, cost: 8000 }],
      }),
    ]);
  });

  /**
   * Como dueño de un restaurante, quiero que cada plato devuelto mueva su costo cuando pasa,
   * para que inventario y Contabilidad coincidan aunque el cliente devuelva solo una parte.
   */
  describe('QUI-1419 — cada reembolso asienta su parte de la línea', () => {
    type Action = 'restock' | 'write_off' | 'no_return';

    /** Línea 11 de `sold` platos, con lo que consumió. Guarda reembolsos y auditoría. */
    function dishLine(sold: number, leaves: any[]) {
      const ledger: any[] = [];
      const audits: any[] = [];
      const t = {
        ...tx({
          inventory_transactions: { findMany: jest.fn().mockResolvedValue(leaves) },
          refund_items: { findMany: jest.fn(async () => [...ledger]) },
        }),
        audit_logs: {
          create: jest.fn(async ({ data }: any) => void audits.push(data)),
          findMany: jest.fn(async ({ where }: any) => audits.filter((row) => row.action === where.action)),
        },
      };
      const line = { ...input().line, quantity: sold };
      /** Registra el renglón sin mover todavía nada, como el que espera a la pasarela. */
      const claim = (refundId: number, quantity: number, inventory_action: Action = 'restock') =>
        void ledger.push({ id: refundId * 10, refund_id: refundId, quantity, inventory_action });
      const move = async (refundId: number) => {
        const row = ledger.find((entry) => entry.refund_id === refundId);
        const post = postCommit();
        const item = dishItem({ quantity: row.quantity, inventory_action: row.inventory_action });
        if (row.inventory_action === 'no_return') {
          jest.spyOn(service as any, 'unitsAlreadyBackByRoute').mockResolvedValue(new Map());
          await (service as any).moveRefundStock(t, {
            orderId: 1, storeId: 10, organizationId: 1, refundId, reason: 'x', userId: 7,
            items: [item],
            orderItems: [{ ...line, products: { id: 333, product_type: 'prepared' }, skip_kds: false }],
            stockUnitsByOrderItem: new Map(), refundItemIdByOrderItem: new Map(), postCommit: post,
          });
        } else {
          await run(t, input({ refundId, line, soldQuantity: sold, fired: true, item, postCommit: post }));
        }
        return post.reclassJobs.map((job: any) => [job.refund_item_id, job.disposition, job.total_cost]);
      };
      const refund = (refundId: number, quantity: number, action: Action = 'restock') => {
        claim(refundId, quantity, action);
        return move(refundId);
      };
      /** Uno de antes de este cambio: movió la bodega y su auditoría no dice qué se asentó. */
      const refundBefore = async (refundId: number, quantity: number, action: Action = 'restock') => {
        await refund(refundId, quantity, action);
        delete audits.at(-1).metadata.booked_cost;
      };
      return { claim, move, refund, refundBefore };
    }
    const TWO = [consumedLeaf()];

    it('1 de 2: vuelve el costo de una, aunque la otra no se devuelva nunca', async () => {
      const { refund } = dishLine(2, TWO);
      expect(await refund(1, 1)).toEqual([[10, 'reuse', 5000]]);
    });

    it('1 + 1: cada una lo suyo, con su propia llave', async () => {
      const { refund } = dishLine(2, TWO);
      expect(await refund(1, 1)).toEqual([[10, 'reuse', 5000]]);
      expect(await refund(2, 1)).toEqual([[20, 'reuse', 5000]]);
    });

    it.each([
      ['restock', 'write_off', 'reuse', 'waste'],
      ['write_off', 'restock', 'waste', 'reuse'],
    ] as const)('%s y luego %s: cada parte va a su destino, solo por las suyas', async (first, second, a, b) => {
      const { refund } = dishLine(2, TWO);
      expect(await refund(1, 1, first)).toEqual([[10, a, 5000]]);
      expect(await refund(2, 1, second)).toEqual([[20, b, 5000]]);
    });

    it('el redondeo lo cierra el último: entre todas suman exacto', async () => {
      const { refund } = dishLine(3, [
        consumedLeaf({ quantity_change: -3, unit_cost: null, total_cost: new Prisma.Decimal(-100) }),
      ]);
      const costs: number[] = [];
      for (const id of [1, 2, 3]) costs.push((await refund(id, 1, id === 2 ? 'write_off' : 'restock'))[0][2]);
      expect(costs).toEqual([33.33, 33.34, 33.33]);
    });

    it('un insumo que no se puede partir va con el plato que lo devolvió a la bodega', async () => {
      const { refund } = dishLine(2, [
        consumedLeaf({ quantity_change: -1, unit_cost: 900, total_cost: new Prisma.Decimal(-900) }),
      ]);
      expect(await refund(1, 1)).toEqual([[10, 'reuse', 900]]);
      expect(await refund(2, 1)).toEqual([]);
    });

    it('lo que no vuelve no mueve costo, ni se lo carga al que sí volvió', async () => {
      const { refund } = dishLine(2, TWO);
      expect(await refund(1, 1, 'no_return')).toEqual([]);
      expect(await refund(2, 1)).toEqual([[20, 'reuse', 5000]]);
    });

    it('si uno espera a la pasarela y otro se le adelanta, no cuentan las mismas unidades', async () => {
      const { claim, move, refund } = dishLine(2, [
        consumedLeaf({ quantity_change: -1, unit_cost: 900, total_cost: new Prisma.Decimal(-900) }),
      ]);
      claim(1, 1);
      expect(await refund(2, 1)).toEqual([]);
      expect(await move(1)).toEqual([[10, 'reuse', 900]]);
    });

    describe('la transición: partes de antes, sin asiento', () => {
      it.each([
        ['restock', 'write_off', 'reuse', 'waste'],
        ['write_off', 'restock', 'waste', 'reuse'],
      ] as const)('%s antes y %s ahora: al completar se asientan las dos, cada una en su destino', async (before, now, a, b) => {
        const { refund, refundBefore } = dishLine(2, TWO);
        await refundBefore(1, 1, before);
        expect(await refund(2, 1, now)).toEqual([[10, a, 5000], [20, b, 5000]]);
      });

      it('mientras no se complete, solo entra lo nuevo; lo de antes entra una vez, al cerrar', async () => {
        const { refund, refundBefore } = dishLine(3, [consumedLeaf({ quantity_change: -300, total_cost: new Prisma.Decimal(-15000) })]);
        await refundBefore(1, 1, 'write_off');
        expect(await refund(2, 1)).toEqual([[20, 'reuse', 5000]]);
        expect(await refund(3, 1)).toEqual([[10, 'waste', 5000], [30, 'reuse', 5000]]);
      });

      it('si la cierra uno que no trae el producto, también entra lo que faltaba', async () => {
        const { refund, refundBefore } = dishLine(2, TWO);
        await refundBefore(1, 1);
        expect(await refund(2, 1, 'no_return')).toEqual([[10, 'reuse', 5000]]);
      });
    });

    it('el mismo reembolso reintentado lleva la misma llave, el mismo valor y su día', async () => {
      const onPreparedDishDisposition = jest.fn().mockResolvedValue(null);
      (service as any).autoEntryService = { onPreparedDishDisposition };
      (service as any).eventEmitter = { emit: jest.fn() };
      const restockedAt = new Date('2026-11-30T15:00:00.000Z');
      for (const _attempt of [1, 2]) {
        const post: any = { ...postCommit(), restockedExits: [] };
        const t = tx({ inventory_transactions: { findMany: jest.fn().mockResolvedValue(TWO) } });
        await run(t, input({ postCommit: post }));
        await (service as any).drainDishPostCommit({ ...post, cancelledTicketIds: [] }, {
          orderId: 1, orderNumber: 'V-1', organizationId: 1, storeId: 10, refundId: 999, restockedAt, userId: 7,
        });
      }
      const [[first], [second]] = onPreparedDishDisposition.mock.calls;
      expect(first).toMatchObject({
        refund_item_id: 70, order_item_id: 11, total_cost: 10000, disposed_at: restockedAt,
      });
      expect(second).toEqual(first);
    });
  });

  describe('QUI-1333 — reembolso tras cancelación parcial', () => {
    // Línea de 4 disparada (400 g, $20.000); antes se cancelaron 2 (reuso de
    // 200 g, $10.000 en el audit parcial). Quedan 2 vendidas y se reembolsan.
    const partialAudit = {
      metadata: {
        order_item_id: 11,
        leaves: [{ product_id: 7, product_variant_id: null, quantity: 200, total_cost: 10000 }],
      },
    };
    const ledger = () =>
      jest.fn().mockResolvedValue([
        consumedLeaf({ quantity_change: -400, total_cost: new Prisma.Decimal(-20000) }),
      ]);

    it('reuso: devuelve solo lo consumido por las unidades que quedan (sin doble retorno)', async () => {
      const auditFind = jest.fn().mockResolvedValue([partialAudit]);
      const t = tx({
        inventory_transactions: { findMany: ledger() },
        refund_items: { findMany: jest.fn().mockResolvedValue([refunded(2)]) },
        audit_logs: { create: jest.fn().mockResolvedValue({ id: 1 }), findMany: auditFind },
      });
      const i = input({ fired: true });

      await run(t, i);

      expect(auditFind).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            resource: 'orders',
            action: 'order_item.prepared_disposition_partial',
            resource_id: 1,
          }),
        }),
      );
      expect(stockLevelManager.updateStock).toHaveBeenCalledTimes(1);
      expect(stockLevelManager.updateStock).toHaveBeenCalledWith(
        expect.objectContaining({ product_id: 7, quantity_change: 200, movement_unit_cost: 50 }),
        t,
      );
      expect(i.postCommit.reclassJobs).toEqual([
        expect.objectContaining({ order_item_id: 11, disposition: 'reuse', total_cost: 10000 }),
      ]);
    });

    it('merma: no mueve stock y reclasifica solo el costo neto', async () => {
      const t = tx({
        inventory_transactions: { findMany: ledger() },
        refund_items: { findMany: jest.fn().mockResolvedValue([refunded(2)]) },
        audit_logs: {
          create: jest.fn().mockResolvedValue({ id: 1 }),
          findMany: jest.fn().mockResolvedValue([partialAudit]),
        },
      });
      const i = input({
        fired: true,
        item: dishItem({ inventory_action: 'write_off', reason: 'se cayó' }),
      });

      await run(t, i);

      expect(stockLevelManager.updateStock).not.toHaveBeenCalled();
      expect(i.postCommit.reclassJobs).toEqual([
        expect.objectContaining({ order_item_id: 11, disposition: 'waste', total_cost: 10000 }),
      ]);
    });
  });

  describe('restock no disparado (reversa sourcing-ledger)', () => {
    it('revierte EXACTO el consumo registrado a costo histórico + recrea la capa', async () => {
      const t = tx({
        inventory_transactions: { findMany: jest.fn().mockResolvedValue([consumedLeaf()]) },
        refund_items: { findMany: jest.fn().mockResolvedValue([refunded(2)]) },
      });
      const i = input();

      await run(t, i);

      // La bodega del insumo se resuelve con la tx del reembolso: sin ella
      // cada insumo pide otra conexión del pool con la transacción abierta.
      expect(stockLevelManager.getDefaultLocationForProduct).toHaveBeenCalledWith(7, undefined, t);

      expect(stockLevelManager.updateStock).toHaveBeenCalledWith(
        expect.objectContaining({
          product_id: 7,
          location_id: 5,
          quantity_change: 200,
          movement_type: 'return',
          movement_unit_cost: 50,
          source_module: 'dish_refund',
        }),
        t,
      );
      expect(t.inventory_cost_layers.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          product_id: 7,
          quantity_remaining: 200,
          unit_cost: new Prisma.Decimal(50),
        }),
      });
    });

    it('parciales acumulados convergen exacto (prorrateo por ledger, no por request)', async () => {
      const t = tx({
        inventory_transactions: {
          findMany: jest.fn().mockResolvedValue([consumedLeaf({ quantity_change: -400, total_cost: new Prisma.Decimal(-20000) })]),
        },
        // Primer parcial de 1 sobre 4 vendidos: cumBefore=0, cumAfter=1.
        refund_items: { findMany: jest.fn().mockResolvedValue([refunded(1)]) },
      });
      const i = input({
        item: dishItem({ quantity: 1 }),
        soldQuantity: 4,
      });

      await run(t, i);

      // round(400×1/4) − round(400×0/4) = 100.
      expect(stockLevelManager.updateStock).toHaveBeenCalledWith(
        expect.objectContaining({ quantity_change: 100 }),
        t,
      );
      // Vuelve una de cuatro: su costo se asienta ya, sin esperar a las demás.
      expect(i.postCommit.reclassJobs).toEqual([
        {
          refund_item_id: 70, order_item_id: 11, organization_id: 1, disposition: 'reuse',
          total_cost: 5000, cost_exits: [{ order_item_id: 11, cost: 5000 }],
        },
      ]);
    });

    it('fire sin receta (consumo vacío) revierte nada pero igual audita + KDS', async () => {
      const t = tx({
        refund_items: { findMany: jest.fn().mockResolvedValue([refunded(2)]) },
      });
      const i = input();

      await run(t, i);

      expect(stockLevelManager.updateStock).not.toHaveBeenCalled();
      expect(t.inventory_cost_layers.create).not.toHaveBeenCalled();
      expect(kitchenFire.cancelTicketItemsForRefund).toHaveBeenCalledWith(t, 1, [11]);
      expect(t.audit_logs.create).toHaveBeenCalled();
      expect(i.postCommit.reclassJobs).toEqual([]);
    });
  });

  describe('write_off disparado (COGS a pérdida)', () => {
    const firedInput = () =>
      input({
        fired: true,
        item: dishItem({ inventory_action: 'write_off' }),
      });

    it('no mueve stock (el fire ya consumió: un damage duplicaría)', async () => {
      const t = tx({
        inventory_transactions: { findMany: jest.fn().mockResolvedValue([consumedLeaf()]) },
        refund_items: { findMany: jest.fn().mockResolvedValue([refunded(2)]) },
      });

      await run(t, firedInput());

      expect(stockLevelManager.updateStock).not.toHaveBeenCalled();
      expect(t.inventory_cost_layers.create).not.toHaveBeenCalled();
    });

    it('cancela el KDS en-tx y encola el SSE post-commit', async () => {
      const t = tx();
      const i = firedInput();

      await run(t, i);

      expect(kitchenFire.cancelTicketItemsForRefund).toHaveBeenCalledWith(t, 1, [11]);
      expect(i.postCommit.cancelledTicketIds).toEqual([9]);
    });

    it('al cubrir la línea encola el reclass waste con el costo consumido', async () => {
      const t = tx({
        inventory_transactions: { findMany: jest.fn().mockResolvedValue([consumedLeaf()]) },
        refund_items: { findMany: jest.fn().mockResolvedValue([refunded(2)]) },
      });
      const i = firedInput();

      await run(t, i);

      expect(i.postCommit.reclassJobs).toEqual([
        { refund_item_id: 70, order_item_id: 11, organization_id: 1, disposition: 'waste', total_cost: 10000 },
      ]);
    });
  });

  describe('COGS + KDS + invariantes', () => {
    it('restock al cubrir la línea encola el reclass reuse (reversa simétrica)', async () => {
      const t = tx({
        inventory_transactions: { findMany: jest.fn().mockResolvedValue([consumedLeaf()]) },
        refund_items: { findMany: jest.fn().mockResolvedValue([refunded(2)]) },
      });
      const i = input();

      await run(t, i);

      expect(i.postCommit.reclassJobs).toEqual([
        {
          refund_item_id: 70, order_item_id: 11, organization_id: 1, disposition: 'reuse', total_cost: 10000,
          cost_exits: [{ order_item_id: 11, cost: 10000 }],
        },
      ]);
    });

    it('la auditoría traza destino, fired, cobertura y hojas revertidas', async () => {
      const t = tx({
        inventory_transactions: { findMany: jest.fn().mockResolvedValue([consumedLeaf()]) },
        refund_items: { findMany: jest.fn().mockResolvedValue([refunded(2)]) },
      });

      await run(t, input());

      expect(t.audit_logs.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          action: 'order_item.refund_dish_disposition',
          resource_id: 1,
          metadata: expect.objectContaining({
            order_item_id: 11,
            refund_id: 999,
            destination: 'reuse',
            fired: false,
            refunded_qty: 2,
            cumulative_refunded_qty: 2,
            consumed_cost: 10000,
            reversed_leaves: [{ product_id: 7, quantity: 200, unit_cost: 50 }],
            booked_cost: 10000,
          }),
        }),
      });
    });

    it('nunca toca inventory_consumed_at_fire (anti-doble-descuento intacto)', async () => {
      // La tx ni siquiera expone order_items: si la rama intentara flipear
      // el flag, esto reventaría. El pago sigue saltando disparados igual.
      const t = tx({
        inventory_transactions: { findMany: jest.fn().mockResolvedValue([consumedLeaf()]) },
        refund_items: { findMany: jest.fn().mockResolvedValue([refunded(2)]) },
      });
      expect((t as any).order_items).toBeUndefined();

      await run(t, input({ fired: true, item: dishItem({ inventory_action: 'write_off' }) }));

      expect((t as any).order_items).toBeUndefined();
      expect(kitchenFire.cancelTicketItemsForRefund).toHaveBeenCalled();
    });
  });

  describe('release-853 paso 7: ledger filtrado por estado (caso d)', () => {
    it('el ledger acumulativo filtra por REFUND_LEDGER_STATES: un failed previo no infla cumAfter', async () => {
      const t = tx({
        inventory_transactions: { findMany: jest.fn().mockResolvedValue([consumedLeaf()]) },
        // La BD ya excluyó al failed por el filtro de estado: solo llegan
        // las filas LEDGER (este refund). Sin el filtro, el failed previo
        // inflaría cumAfter y el prorrateo repondría insumos de más.
        refund_items: { findMany: jest.fn().mockResolvedValue([refunded(2)]) },
      });
      const i = input();

      await run(t, i);

      expect(t.refund_items.findMany).toHaveBeenCalledWith({
        where: {
          order_item_id: 11,
          refunds: { state: { in: [...REFUND_LEDGER_STATES] } },
        },
        select: { id: true, refund_id: true, quantity: true, inventory_action: true },
      });
      // cumAfter = 2 (solo este refund) ⇒ reversa exacta, sin sobre-reposición.
      expect(stockLevelManager.updateStock).toHaveBeenCalledWith(
        expect.objectContaining({ product_id: 7, quantity_change: 200 }),
        t,
      );
      expect(i.postCommit.reclassJobs).toEqual([
        {
          refund_item_id: 70, order_item_id: 11, organization_id: 1, disposition: 'reuse', total_cost: 10000,
          cost_exits: [{ order_item_id: 11, cost: 10000 }],
        },
      ]);
    });
  });
});
