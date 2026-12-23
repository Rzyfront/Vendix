import { RegisteredTool } from '../interfaces/tool.interface';
import { createDispatchTools } from './dispatch.tools';
import { createExpenseTools } from './expenses.tools';
import { createKitchenTools } from './kitchen.tools';
import { createMarketingTools } from './marketing.tools';
import { createPaymentTools } from './payments.tools';
import { createPurchasingTools } from './purchasing.tools';

/**
 * «Listo» de verdad: estas escrituras responden con lo que quedó guardado,
 * leído de nuevo, y no con lo que devolvió (o se pidió a) la escritura.
 *
 * Una escritura nueva que relea se agrega aquí. No cubre todas las
 * herramientas de Vex: solo las que ya releen.
 */
const CONTEXT = { organization_id: 3, store_id: 7, user_id: 11, roles: [] };

interface Case {
  name: string;
  args: Record<string, unknown>;
  /** `read` responde primero lo previo a escribir y después lo que quedó. */
  build: (read: jest.Mock) => RegisteredTool[];
  before: unknown[];
  saved: unknown;
  /** Dato que solo está en lo guardado. */
  truth: string;
}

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
          getPaymentStatus: read,
          refundPayment: jest.fn().mockResolvedValue({ data: { status: 'succeeded' } }),
        },
      } as any),
    before: [PAID],
    saved: { data: { status: 'refunded', amount: 777 } },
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
];

describe('las escrituras responden lo que quedó guardado', () => {
  const run = async ({ name, args, build, before }: Case, last: (m: jest.Mock) => void) => {
    const read = jest.fn();
    for (const value of before) read.mockResolvedValueOnce(value);
    last(read);
    const tool = build(read).find((t) => t.name === name)!;
    return JSON.parse(await tool.handler!(args, CONTEXT as any));
  };

  it.each(CASES.map((c) => [c.name, c] as const))('%s', async (_name, c) => {
    const answer = await run(c, (read) => read.mockResolvedValue(c.saved));
    expect(answer.verificado).toBe(true);
    expect(JSON.stringify(answer.quedo)).toContain(c.truth);
  });

  it.each(CASES.map((c) => [c.name, c] as const))(
    '%s: si no puede releer lo dice, y no responde un error que invite a repetir',
    async (_name, c) => {
      const answer = await run(c, (read) => read.mockRejectedValue(new Error('timeout')));
      expect(answer.error).toBeUndefined();
      expect(answer.verificado).toBe(false);
      expect(answer.nota).toMatch(/No lo repitas/);
    },
  );
});
