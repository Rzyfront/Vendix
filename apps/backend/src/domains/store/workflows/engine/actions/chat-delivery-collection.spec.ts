import { RequestContextService } from '@common/context/request-context.service';
import { DispatchNotesService } from '../../../dispatch-notes/dispatch-notes.service';
import { buildStopsData, derivePendingAmount, deriveStopIsPrepaid } from '../../../dispatch-routes/utils/route-stop-calc';
import { OrdersService } from '../../../orders/orders.service';
import { WorkflowSalesActions } from './sales.actions';
import { WorkflowActionContext } from './workflow-action.types';

// The durable outbox write has its own spec (workflow-trigger.fanout.spec.ts).
jest.mock('../workflow-trigger.outbox', () => ({ recordTriggerEvent: jest.fn().mockResolvedValue(false) }));

/**
 * Review r12 of QUI-1547 (m1) · DINERO: a delivery the AI creates from a chat
 * and nobody charged reaches the route sheet as «to collect». The real
 * services, one after the other: the action, the order, its dispatch and the
 * stop of the route; only the database is simulated.
 */
describe('QUI-1547 · from the chat to the route sheet: who delivers has to collect it', () => {
  const CONTEXT = { store_id: 1, organization_id: 2, user_id: 5, is_super_admin: false, is_owner: true, permissions: [] as string[] };
  const PRODUCT = {
    id: 8,
    name: 'Hamburguesa doble',
    base_price: '21000',
    product_type: 'physical',
    requires_booking: false,
    pricing_type: 'unit',
    price_unit_quantity: null,
    is_on_sale: false,
    sale_price: null,
    service_pricing_type: null,
    service_duration_minutes: null,
    product_tax_assignments: [],
    product_variants: [],
    stock_levels: [],
  };
  /** The row the order service saved. */
  let saved: Record<string, any>;
  let actions: WorkflowSalesActions;
  let noteData: Record<string, any>;

  const ctx = (map: Record<string, unknown>): WorkflowActionContext =>
    ({
      instance: { id: 9, store_id: 1, organization_id: 2, reference: 'FLU-000001' },
      map,
      actingUserId: 5,
      permissions: [],
      asPublisher: (fn: () => Promise<unknown>) => RequestContextService.runIsolated(CONTEXT, fn),
    }) as unknown as WorkflowActionContext;

  beforeEach(() => {
    saved = {};
    noteData = {};
    const prisma: Record<string, any> = {
      workflow_instance_events: { findFirst: jest.fn().mockResolvedValue({ payload: { trigger: 'whatsapp.message_received', conversation_id: 31 } }) },
      workflow_instances: { findFirst: jest.fn().mockResolvedValue(null) },
      products: { findMany: jest.fn().mockResolvedValue([PRODUCT]), findFirst: jest.fn().mockResolvedValue(PRODUCT), findUnique: jest.fn().mockResolvedValue(PRODUCT) },
      product_variants: { findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null) },
      crm_conversations: { findFirst: jest.fn().mockResolvedValue({ contact_name: 'Ana', contact_address: '+573001112233' }) },
      crm_messages: { findMany: jest.fn().mockResolvedValue([]) },
      stores: { findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn().mockResolvedValue({ industries: ['retail'], organization_id: 2 }) },
      store_settings: { findFirst: jest.fn().mockResolvedValue({ settings: {}, stores: { timezone: 'America/Bogota' } }) },
      tax_categories: { findMany: jest.fn().mockResolvedValue([]) },
      orders: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn(async ({ data }: { data: Record<string, any> }) => {
          // The defaults of the schema, as the database would fill them.
          saved = { id: 801, total_paid: 0, remaining_balance: 0, payment_form: '1', ...data };
          return { ...saved, order_items: [] };
        }),
      },
      $transaction: jest.fn((run: (tx: unknown) => unknown) => run(prisma)),
      withoutScope: () => prisma,
    };
    const orders = new OrdersService(
      prisma as any,
      {} as any,
      { emit: jest.fn() } as any,
      { getStoreCurrency: jest.fn().mockResolvedValue('COP') } as any,
      { validateOrThrow: jest.fn() } as any,
      { reserveStock: jest.fn(), getDefaultLocationForProduct: jest.fn().mockResolvedValue(1) } as any,
      { allocateForLine: jest.fn(async (_s: number, _p: number, _v: number, quantity: number) => ({ slices: [{ location_id: 1, quantity }], allocated: quantity, available: quantity, shortfall: 0 })) } as any,
      {} as any,
      {} as any,
      { quoteDiscounts: jest.fn(), resolveDiscountCode: jest.fn().mockResolvedValue({ kind: 'none' }) } as any,
      {} as any,
      { logCreate: jest.fn(), logCustom: jest.fn(), log: jest.fn() } as any,
      { pushOrderEvent: jest.fn() } as any,
      undefined,
      undefined,
      undefined,
      {
        assertLinesAvailable: jest.fn().mockResolvedValue([]),
        resolveEffectiveTracking: jest.fn().mockReturnValue(false),
        resolveInventoryPolicy: jest.fn().mockResolvedValue({ allowOversell: false, allowIngredientOveruse: true }),
      } as any,
    );
    actions = new WorkflowSalesActions(prisma as never, orders, {} as never, {} as never, {} as never, undefined, { addSystemNote: jest.fn().mockResolvedValue(1) } as never);
  });
  afterEach(() => jest.restoreAllMocks());

  /** The dispatch of the saved order, with the real service. */
  async function dispatch(order: Record<string, any>): Promise<void> {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 1, user_id: 5 } as any);
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ state: 'processing' }]),
      refund_items: { findMany: jest.fn().mockResolvedValue([]) },
      dispatch_notes: {
        create: jest.fn(async ({ data }: { data: Record<string, any> }) => {
          noteData = data;
          return { id: 7, dispatch_number: 'REM-1', store_id: 1, order_id: order.id, sales_order_id: null };
        }),
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    const service = new DispatchNotesService(
      {
        orders: { findFirst: jest.fn().mockResolvedValue(order) },
        dispatch_notes: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue({ id: 5 }) },
        stock_reservations: { findFirst: jest.fn().mockResolvedValue({ location_id: 1 }) },
        $transaction: jest.fn((run: (client: unknown) => unknown) => run(tx)),
      } as any,
      { generateNextNumber: jest.fn().mockResolvedValue('REM-1') } as any,
      {} as any,
      { emit: jest.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
      { recomputeOrderFulfillment: jest.fn() } as any,
      undefined as any,
    );
    jest.spyOn(service as any, 'validateDispatchItemsStock').mockResolvedValue(undefined);
    await service.createFromOrder(order.id, { items: [{ order_item_id: 11, dispatched_quantity: 2, location_id: 1 }] } as any);
  }

  const toDispatch = (over: Record<string, unknown> = {}): Record<string, any> => ({
    ...saved,
    state: 'processing',
    addresses_orders_shipping_address_idToaddresses: null,
    customer_id: 9,
    users: { first_name: 'Ana', last_name: 'Pérez', document_number: '123' },
    order_items: [{ id: 11, product_id: 8, product_variant_id: null, quantity: 2, unit_price: 21000, tax_amount_item: 0 }],
    ...over,
  });
  const stopOf = (order: Record<string, any>) => {
    const note = { needs_collection: noteData.needs_collection, grand_total: noteData.grand_total, invoice: null, order: { remaining_balance: order.remaining_balance } };
    const [stop] = buildStopsData([{ dispatch_note_id: 7 } as any], new Map([[7, note as any]]));
    return { saved: stop.is_prepaid, prepaid: deriveStopIsPrepaid({ dispatch_note: note }), toCollect: derivePendingAmount({ dispatch_note: note }) };
  };

  const DELIVERY = {
    items: [{ product_id: 8, quantity: 2 }],
    contact_name: 'Ana Pérez',
    delivery_type: 'home_delivery',
    delivery_address: 'Calle 5 # 10-20, barrio Centro',
    payment_method: 'Efectivo al recibir',
  };

  it('a delivery nobody charged: the order owes its total and the courier sees what to collect', async () => {
    await actions.handlers['vendix.order.create']!(ctx(DELIVERY));
    expect(saved).toMatchObject({ delivery_type: 'home_delivery', channel: 'whatsapp', grand_total: 42000, total_paid: 0, remaining_balance: 42000 });

    // Review r24 (m3): the address is the one the chat saved, nobody types it again.
    expect(saved.shipping_address_snapshot).toEqual({ address_line1: 'Calle 5 # 10-20, barrio Centro' });
    const order = toDispatch();
    await dispatch(order);
    expect(noteData.needs_collection).toBe(true);
    expect(stopOf(order)).toEqual({ saved: false, prepaid: false, toCollect: 42000 });
  });

  it('once it is paid, the same stop has nothing to collect', async () => {
    await actions.handlers['vendix.order.create']!(ctx(DELIVERY));
    const order = toDispatch({ total_paid: 42000, remaining_balance: 0 });
    await dispatch(order);
    expect(noteData.needs_collection).toBe(false);
    expect(stopOf(order)).toEqual({ saved: true, prepaid: true, toCollect: 0 });
  });

  it('an order to pick up keeps being born as before', async () => {
    await actions.handlers['vendix.order.create']!(ctx({ ...DELIVERY, delivery_type: 'pickup', delivery_address: undefined }));
    expect(saved).toMatchObject({ delivery_type: 'pickup', grand_total: 42000, remaining_balance: 0 });
    expect(saved.shipping_address_snapshot).toBeUndefined();
  });

  it('review r21 (M4): a fixed-product WhatsApp delivery still sets unpaid_delivery and keeps address/payment/contact', async () => {
    await actions.handlers['vendix.order.create']!(
      ctx({
        product_id: 8,
        quantity: 2,
        contact_name: 'Ana Pérez',
        delivery_type: 'home_delivery',
        delivery_address: 'Calle 5 # 10-20, barrio Centro',
        payment_method: 'Efectivo al recibir',
      }),
    );
    expect(saved).toMatchObject({
      delivery_type: 'home_delivery',
      channel: 'whatsapp',
      grand_total: 42000,
      total_paid: 0,
      remaining_balance: 42000,
    });
    expect(saved.notes).toContain('Calle 5 # 10-20');
  });
});
