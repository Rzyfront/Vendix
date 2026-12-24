import { createCashRegisterTools } from './cash-register.tools';
import { createCostCenterVexTools } from './cost-center-vex.tools';
import { createDispatchTools } from './dispatch.tools';
import { createExpenseTools } from './expenses.tools';
import { createKitchenTools } from './kitchen.tools';
import { createMarketingTools } from './marketing.tools';
import { createPaymentTools } from './payments.tools';
import { createPurchasingTools } from './purchasing.tools';
import { createReservationsTools } from './reservations.tools';
import type { ReadBackCase } from '../../../testing/write-readback-cases/case';
import { CATALOG_CASES } from '../../../testing/write-readback-cases/catalog.cases';
import { CRM_CASES } from '../../../testing/write-readback-cases/crm.cases';
import { OPS_CASES } from '../../../testing/write-readback-cases/ops.cases';
import { STOCK_CASES } from '../../../testing/write-readback-cases/stock.cases';

/**
 * «Listo» de verdad: estas escrituras responden con lo que quedó guardado,
 * leído de nuevo, y no con lo que devolvió (o se pidió a) la escritura.
 *
 * Una escritura nueva que relea se agrega aquí. No cubre todas las
 * herramientas de Vex: solo las que ya releen. Las demás están pendientes.
 */
const CONTEXT = { organization_id: 3, store_id: 7, user_id: 11, roles: [] };

type Case = ReadBackCase;

const PO = { id: 5, order_number: 'OC-5', status: 'draft', total_amount: 1, purchase_order_items: [] };
const ROUTE = { id: 9, route_number: 'PLN-9', status: 'in_transit', stops: [] };
const PAID = { data: { status: 'succeeded', amount: 100 } };

const CASES: Case[] = [
  {
    name: 'manage_purchase_orders',
    args: { action: 'update', purchase_order_id: 5, items: [{ product_id: 1, quantity: 2 }] },
    build: (read) =>
      createPurchasingTools({
        purchaseOrdersService: {
          findOne: read,
          applyDraftEdit: jest.fn().mockResolvedValue({
            order_number: 'OC-5', header: [], lines: [], skipped: [], warnings: [],
            total_before: 1, total_after: 2, problem: null,
          }),
        },
      } as any),
    before: [PO],
    saved: { ...PO, total_amount: 777 },
    truth: '777',
  },
  {
    name: 'create_promotion',
    args: { name: 'P', type: 'percentage', value: 5, start_date: '2026-10-01' },
    build: (read) =>
      createMarketingTools({
        promotionsService: {
          findOne: read,
          resolveDraftTargets: jest
            .fn()
            .mockResolvedValue({ targets: [], skipped: [], code_problem: null }),
          create: jest.fn().mockResolvedValue({ id: 1, name: 'P', value: 5 }),
        },
      } as any),
    before: [],
    saved: { id: 1, name: 'P', value: 777 },
    truth: '777',
  },
  {
    name: 'refund_payment',
    args: { payment_id: 'TX' },
    build: (read) =>
      createPaymentTools({
        paymentsService: {
          getPaymentStatus: jest.fn().mockResolvedValue(PAID),
          getRefundChannel: jest.fn().mockResolvedValue({ payment_row_id: 9 }),
          getSavedRefund: read,
          refundPayment: jest.fn().mockResolvedValue({ data: { status: 'succeeded' } }),
        },
      } as any),
    before: [],
    saved: { state: 'completed', amount: 777 },
    truth: '777',
  },
  {
    name: 'create_pos_payment',
    args: { mode: 'existing_order', order_id: 4, amount: 1, store_payment_method_id: 5 },
    build: (read) =>
      createPaymentTools({
        paymentsService: {
          processPayment: jest.fn().mockResolvedValue({
            data: { success: true, status: 'succeeded', transactionId: 'TX' },
          }),
          getSavedPayment: read,
        },
        storePaymentMethodsService: { findOne: jest.fn().mockResolvedValue({ name: 'Efectivo' }) },
      } as any),
    before: [],
    saved: { state: 'succeeded', amount: 777, order_id: 4, order_number: 'ORD-4' },
    truth: '777',
  },
  {
    name: 'approve_receive_purchase_order',
    args: { action: 'approve', purchase_order_id: 5 },
    build: (read) =>
      createPurchasingTools({
        purchaseOrdersService: { findOne: read, approve: jest.fn().mockResolvedValue({}) },
      } as any),
    before: [PO],
    saved: { ...PO, status: 'estado-leido' },
    truth: 'estado-leido',
  },
  {
    name: 'approve_receive_purchase_order',
    args: {
      action: 'receive',
      purchase_order_id: 5,
      items: [{ id: 1, quantity_received: 2 }],
    },
    build: (read) =>
      createPurchasingTools({
        purchaseOrdersService: { findOne: read, receive: jest.fn().mockResolvedValue({}) },
      } as any),
    before: [{ ...PO, status: 'approved' }],
    saved: {
      ...PO,
      status: 'partial',
      purchase_order_items: [{ id: 1, quantity_ordered: 900, quantity_received: 777 }],
    },
    truth: '777',
  },
  {
    name: 'record_po_payment',
    args: {
      purchase_order_id: 5,
      amount: 1,
      payment_date: '2026-12-23',
      payment_method: 'efectivo',
    },
    build: (read) =>
      createPurchasingTools({
        purchaseOrdersService: {
          findOne: read,
          getPayments: jest
            .fn()
            .mockResolvedValueOnce([])
            .mockResolvedValue([{ id: 77, amount: 1 }]),
          registerPayment: jest.fn().mockResolvedValue({ id: 77 }),
        },
      } as any),
    before: [PO],
    saved: { ...PO, total_amount: 778, payment_status: 'partial' },
    truth: '777',
  },
  {
    name: 'open_cash_session',
    args: { cash_register_id: 2, opening_amount: 1 },
    build: (read) =>
      createCashRegisterTools({
        sessionsService: { findOne: read, openSession: jest.fn().mockResolvedValue({ id: 6 }) },
      } as any),
    before: [],
    saved: { id: 6, status: 'open', opening_amount: 777 },
    truth: '777',
  },
  {
    name: 'close_cash_session',
    args: { session_id: 5, actual_closing_amount: 1 },
    build: (read) =>
      createCashRegisterTools({
        sessionsService: {
          findOne: read,
          isBlindClose: jest.fn().mockResolvedValue(false),
          getCashSummary: jest.fn().mockRejectedValue(new Error('sin resumen')),
          closeSession: jest.fn().mockResolvedValue({ id: 5 }),
        },
      } as any),
    before: [{ id: 5, status: 'open' }],
    saved: { id: 5, status: 'closed', actual_closing_amount: 777 },
    truth: '777',
  },
  {
    name: 'create_coupon',
    args: {
      code: 'ABC',
      name: 'Cupón',
      discount_type: 'PERCENTAGE',
      discount_value: 1,
      valid_from: '2026-12-01',
      valid_until: '2026-12-31',
    },
    build: (read) =>
      createMarketingTools({
        couponsService: { findOne: read, create: jest.fn().mockResolvedValue({ id: 4 }) },
      } as any),
    before: [],
    saved: { id: 4, code: 'ABC', discount_value: 777 },
    truth: '777',
  },
  {
    name: 'transition_route_stop',
    args: { action: 'close', route_id: 9, declared_cash: 0 },
    build: (read) =>
      createDispatchTools({
        dispatchRoutesService: { findOne: read },
        routeFlowService: {
          close: jest.fn().mockResolvedValue({}),
          getCloseOptions: jest.fn().mockResolvedValue({ cash_required: false, sessions: [] }),
        },
      } as any),
    before: [ROUTE],
    saved: { ...ROUTE, total_collected: 777 },
    truth: '777',
  },
  {
    name: 'transition_kitchen_ticket',
    args: { ticket_id: 7, action: 'ready', ticket_status_seen: 'in_preparation' },
    build: (read) =>
      createKitchenTools({
        kitchenFireService: { findTicketById: read, markReady: jest.fn().mockResolvedValue({}) },
      } as any),
    before: [{ status: 'in_preparation' }],
    saved: { status: 'estado-leido' },
    truth: 'estado-leido',
  },
  {
    name: 'approve_expense',
    args: { expense_id: 9 },
    build: (read) =>
      createExpenseTools({
        expensesService: { findOne: read },
        expenseFlowService: { approve: jest.fn().mockResolvedValue({ id: 9 }) },
      } as any),
    before: [{ id: 9, state: 'pending', amount: 1 }],
    saved: { id: 9, state: 'approved', amount: 777 },
    truth: '777',
  },
  {
    name: 'create_expense',
    args: { amount: 1, expense_date: '2026-12-23' },
    build: (read) =>
      createExpenseTools({
        expensesService: { findOne: read, create: jest.fn().mockResolvedValue({ id: 9 }) },
      } as any),
    before: [],
    saved: { id: 9, state: 'pending', amount: 777 },
    truth: '777',
  },
  {
    name: 'record_cash_movement',
    args: { session_id: 5, type: 'cash_in', amount: 1 },
    build: (read) =>
      createCashRegisterTools({
        sessionsService: {
          findOne: jest.fn().mockResolvedValue({ id: 5, status: 'open' }),
          isBlindClose: jest.fn().mockResolvedValue(false),
        },
        movementsService: {
          findBySession: read,
          createManualMovement: jest.fn().mockResolvedValue({ id: 44 }),
        },
      } as any),
    before: [],
    saved: [{ id: 43, amount: 1 }, { id: 44, type: 'cash_in', amount: 777 }],
    truth: '777',
  },
  {
    name: 'transition_booking',
    args: { booking_id: 3, action: 'confirm' },
    build: (read) =>
      createReservationsTools({
        reservationsService: {
          findOne: read,
          confirm: jest.fn().mockResolvedValue({ id: 3, status: 'confirmed' }),
        },
      } as any),
    before: [{ id: 3, status: 'pending' }],
    saved: { id: 3, status: 'estado-leido' },
    truth: 'estado-leido',
  },
  {
    name: 'update_cost_center',
    args: { cost_center: 'BOD', new_name: 'Bodega 2' },
    build: (read) =>
      createCostCenterVexTools({
        costCenters: { findAll: read, update: jest.fn().mockResolvedValue({ id: 6, code: 'BOD' }) },
      } as any),
    before: [[{ id: 6, code: 'BOD', name: 'Bodega', kind: 'operational', is_active: true }]],
    saved: [{ id: 6, code: 'BOD', name: 'nombre-leido', is_active: true }],
    truth: 'nombre-leido',
  },
  ...CATALOG_CASES,
  ...STOCK_CASES,
  ...CRM_CASES,
  ...OPS_CASES,
];

describe('las escrituras responden lo que quedó guardado', () => {
  const run = async ({ name, args, build, before }: Case, last: (m: jest.Mock) => void) => {
    const read = jest.fn();
    for (const value of before) read.mockResolvedValueOnce(value);
    last(read);
    const tool = build(read).find((t) => t.name === name)!;
    return JSON.parse(await tool.handler!(args, CONTEXT as any));
  };

  it.each(CASES.map((c) => [`${c.name} ${c.label ?? c.args.action ?? ''}`.trim(), c] as const))('%s', async (_name, c) => {
    const answer = await run(c, (read) => read.mockResolvedValue(c.saved));
    expect(answer.verificado).toBe(true);
    expect(JSON.stringify(answer.quedo)).toContain(c.truth);
  });

  it.each(CASES.map((c) => [`${c.name} ${c.label ?? c.args.action ?? ''}`.trim(), c] as const))(
    '%s: si no puede releer lo dice, y no responde un error que invite a repetir',
    async (_name, c) => {
      const answer = await run(c, (read) => read.mockRejectedValue(new Error('timeout')));
      expect(answer.error).toBeUndefined();
      expect(answer.verificado).toBe(false);
      expect(answer.nota).toMatch(/No lo repitas/);
    },
  );
});
