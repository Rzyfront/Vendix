import { RequestContextService } from '@common/context/request-context.service';
import { WorkflowInstanceRow } from '../workflow-engine.types';
import { CreateOrderDto } from '../../../orders/dto/create-order.dto';
import { ApplyOrderCouponDto } from '../../../orders/dto/apply-order-coupon.dto';
import { CreateQuotationDto } from '../../../quotations/dto/create-quotation.dto';
import { CreatePaymentLinkDto } from '../../../payment-links/dto/create-payment-link.dto';
import { COMPLETED_REFUNDS_NET_SELECT } from '../../../orders/shared/refund-cancelled-lines.util';
import { WorkflowSalesActions } from './sales.actions';
import { WorkflowActionContext, WorkflowActionInputError, WorkflowNeedsPersonError } from './workflow-action.types';

const PERMISSIONS = ['store:orders:create', 'store:accounts_receivable:payment'];

/** `started` event of a request born from a WhatsApp message. */
const CHAT_EVENT = { payload: { conversation_id: 31 } };

describe('WorkflowSalesActions (QUI-1225 F1)', () => {
  let seen: Array<Record<string, unknown> | undefined>;
  const snapshot = () => {
    seen.push(RequestContextService.getContext() as unknown as Record<string, unknown>);
  };
  const prisma: Record<string, any> = {
    products: { findFirst: jest.fn() },
    store_settings: {
      findFirst: jest.fn().mockResolvedValue({ settings: {}, stores: { timezone: 'America/Bogota' } }),
    },
    product_variants: { findFirst: jest.fn() },
    store_users: { findFirst: jest.fn() },
    orders: { findFirst: jest.fn() },
    workflow_instance_events: { findFirst: jest.fn() },
    workflow_instances: { findFirst: jest.fn() },
    withoutScope: () => prisma,
  };
  const orders = { create: jest.fn(), applyOrderCoupon: jest.fn() };
  const receivables = { registerPayment: jest.fn() };
  const quotations = { create: jest.fn(), convertToOrder: jest.fn() };
  const paymentLinks = { create: jest.fn() };
  let actions: WorkflowSalesActions;

  const ctx = (map: Record<string, unknown>): WorkflowActionContext => ({
    instance: { id: 9, store_id: 1, organization_id: 2, reference: 'FLU-000001' } as unknown as WorkflowInstanceRow,
    map,
    actingUserId: 5,
    permissions: PERMISSIONS,
    asPublisher: (fn) =>
      RequestContextService.runIsolated(
        {
          store_id: 1,
          organization_id: 2,
          user_id: 5,
          is_super_admin: false,
          is_owner: false,
          permissions: PERMISSIONS,
        },
        fn,
      ),
  });
  const run = (action: keyof WorkflowSalesActions['handlers'], map: Record<string, unknown>) =>
    actions.handlers[action]!(ctx(map));

  beforeEach(() => {
    jest.resetAllMocks();
    seen = [];
    prisma.products.findFirst.mockImplementation(async () => (snapshot(), {
      name: 'Camiseta',
      base_price: '50000',
      product_type: 'physical',
      is_on_sale: false,
      sale_price: null,
      service_pricing_type: null,
      service_duration_minutes: null,
    }));
    prisma.store_users.findFirst.mockResolvedValue({ id: 1 });
    // A sale just created by «Vender» or the POS: born with the schema default
    // remaining_balance 0 and no settled payment (review r3 H1).
    prisma.orders.findFirst.mockResolvedValue({
      grand_total: '200000.00',
      remaining_balance: '0.00',
      payment_form: '1',
      payments: [],
    });
    prisma.product_variants.findFirst.mockResolvedValue({
      name: 'Talla M',
      price_override: '55000',
      is_on_sale: false,
      sale_price: null,
      service_pricing_type: null,
      service_duration_minutes: null,
    });
    orders.create.mockImplementation(async () => (snapshot(), { id: 801 }));
    receivables.registerPayment.mockImplementation(
      async () => (snapshot(), { payment: { id: 901 }, ar: { id: 40 } }),
    );
    quotations.create.mockImplementation(async () => (snapshot(), { id: 601 }));
    quotations.convertToOrder.mockImplementation(
      async () => (snapshot(), { id: 601, converted_order_id: 802 }),
    );
    orders.applyOrderCoupon.mockReset().mockImplementation(async () => (snapshot(), { id: 801 }));
    paymentLinks.create.mockImplementation(async () => (snapshot(), {
      success: true,
      data: { id: 55, checkout_url: 'https://checkout.wompi.co/l/abc' },
    }));
    actions = new WorkflowSalesActions(
      prisma as never,
      orders as never,
      receivables as never,
      quotations as never,
      paymentLinks as never,
    );
  });

  const expectPublisherContext = (i = 0) =>
    expect(seen[i]).toMatchObject({ store_id: 1, organization_id: 2, user_id: 5, is_owner: false });

  it('registers the sales actions of the registry', () => {
    expect(Object.keys(actions.handlers).sort()).toEqual(
      [
        'vendix.order.create',
        'vendix.receivable.register_payment',
        'vendix.quotation.create',
        'vendix.quotation.convert_to_order',
        'vendix.order.apply_coupon',
        'vendix.payment_link.create',
      ].sort(),
    );
  });

  /** The request `id` was started by a message of a WhatsApp chat. */
  const fromChat = (id: number) =>
    prisma.workflow_instance_events.findFirst.mockImplementation(async ({ where }) =>
      where.instance_id === id ? CHAT_EVENT : null,
    );

  describe('QUI-1547: the order and the quotation of a WhatsApp chat', () => {
    const row = (id: number, name: string, over: Record<string, unknown> = {}) => ({
      id,
      name,
      base_price: '10000',
      product_type: 'physical',
      requires_booking: false,
      pricing_type: 'unit',
      price_unit_quantity: 1,
      is_on_sale: false,
      sale_price: null,
      service_pricing_type: null,
      service_duration_minutes: null,
      product_tax_assignments: [],
      product_variants: [],
      stock_levels: [],
      ...over,
    });
    const conversations = { addSystemNote: jest.fn() };
    const ITEMS = [
      { product_id: 7, quantity: 2, notes: 'sin cebolla' },
      { product_id: 8, quantity: 1 },
    ];
    let marks: unknown[];
    let groups: unknown[];
    const productOptions = { isEnabled: jest.fn(), applicableForProduct: jest.fn() };

    beforeEach(() => {
      fromChat(9);
      marks = [];
      groups = [];
      productOptions.isEnabled.mockResolvedValue(true);
      productOptions.applicableForProduct.mockImplementation(async (_store: number, id: number) => (id === 7 ? groups : []));
      const catalog = [
        row(7, 'Hamburguesa', { product_type: 'prepared' }),
        row(8, 'Gaseosa', { base_price: '3000' }),
        row(9, 'Corte', { requires_booking: true }),
        row(10, 'Queso', { pricing_type: 'weight' }),
        row(11, 'Camiseta', { product_variants: [{ id: 70, name: 'M', sku: 'M' }, { id: 71, name: 'L', sku: 'L' }] }),
      ];
      prisma.products.findMany = jest.fn(async ({ where }: any) => catalog.filter((p) => where.id.in.includes(p.id)));
      prisma.crm_conversations = {
        findFirst: jest.fn(async () => ({ contact_name: 'Ana WA', contact_address: '+573001112233' })),
      };
      prisma.crm_messages = { findMany: jest.fn(async () => marks) };
      prisma.orders.findMany = jest.fn(async () => [
        {
          id: 700,
          order_number: 'ORD-700',
          grand_total: '23000',
          notes: 'Entrega: Domicilio\nDirección: Calle 10 # 5-20\nContacto: Ana WA · +573001112233\nMedio de pago: Nequi',
          internal_notes: null,
          order_items: [
            { product_id: 8, product_variant_id: null, quantity: '1', notes: null },
            { product_id: 7, product_variant_id: null, quantity: '2', notes: 'Sin cebolla' },
          ],
        },
      ]);
      orders.create.mockResolvedValue({ id: 801, order_number: 'ORD-801', grand_total: '23000' });
      quotations.create.mockResolvedValue({ id: 601, quotation_number: 'COT-601', grand_total: '23000' });
      conversations.addSystemNote.mockResolvedValue(1);
      actions = new WorkflowSalesActions(
        prisma as never,
        orders as never,
        receivables as never,
        quotations as never,
        paymentLinks as never,
        undefined,
        conversations as never,
        productOptions as never,
      );
    });

    it('creates one real order with every product, the contact, the delivery and the payment', async () => {
      const result = await run('vendix.order.create', {
        items: ITEMS,
        contact_name: 'Ana Ríos',
        delivery_type: 'home_delivery',
        delivery_address: 'Calle 10 # 5-20, barrio Centro',
        payment_method: 'Nequi',
      });
      expect(orders.create).toHaveBeenCalledTimes(1);
      // DINERO (review r12 m1): nobody charged it, so who delivers it collects it.
      expect(orders.create.mock.calls[0][2]).toEqual({ enforcePriceOverridePermission: true, created_by_flow: true, unpaid_delivery: true, delivery_address: 'Calle 10 # 5-20, barrio Centro' });
      const dto = orders.create.mock.calls[0][0];
      expect(dto).toMatchObject({
        channel: 'whatsapp',
        customer_alias: 'Ana Ríos',
        delivery_type: 'home_delivery',
        subtotal: 23000,
        total_amount: 23000,
      });
      expect(dto.items).toEqual([
        expect.objectContaining({ product_id: 7, quantity: 2, unit_price: 10000, total_price: 20000, notes: 'sin cebolla', product_type: 'prepared' }),
        expect.objectContaining({ product_id: 8, quantity: 1, unit_price: 3000, total_price: 3000 }),
      ]);
      expect(dto.notes).toContain('Dirección: Calle 10 # 5-20, barrio Centro');
      expect(dto.notes).toContain('Contacto: Ana Ríos · +573001112233');
      expect(dto.notes).toContain('Medio de pago: Nequi');
      // What the AI confirms is what was saved.
      expect(result).toMatchObject({
        record_id: 801,
        noted: true,
        receipt: { kind: 'order', number: 'ORD-801', total: 23000, shipping_included: false },
      });
      expect(conversations.addSystemNote).toHaveBeenCalledWith(31, expect.stringContaining('ORD-801'), {
        business_ref_type: 'order',
        business_ref_id: 801,
      });
    });

    it('the same order a moment later is the one already created, never a second one', async () => {
      marks = [{ business_ref_id: 700 }];
      await expect(run('vendix.order.create', { items: ITEMS })).resolves.toMatchObject({
        record_id: 700,
        receipt: { number: 'ORD-700', already_created: true },
      });
      expect(orders.create).not.toHaveBeenCalled();
    });

    it.each([
      ['more units', [{ product_id: 7, quantity: 3, notes: 'sin cebolla' }, ITEMS[1]]],
      ['fewer units', [{ product_id: 7, quantity: 1, notes: 'sin cebolla' }, ITEMS[1]]],
      ['one product more', [...ITEMS, { product_id: 11, product_variant_id: 70, quantity: 1 }]],
      ['one product less', [ITEMS[0]]],
      ['only the product to add', [{ product_id: 11, product_variant_id: 70, quantity: 1 }]],
    ])('%s right after the order was created: a person corrects it, never a second order (review r3 M1)', async (_name, items) => {
      marks = [{ business_ref_id: 700 }];
      const failed = run('vendix.order.create', { items });
      await expect(failed).rejects.toBeInstanceOf(WorkflowNeedsPersonError);
      await expect(failed).rejects.toThrow('ORD-700');
      expect(orders.create).not.toHaveBeenCalled();
    });

    it('with the first order cancelled the new one is created', async () => {
      marks = [{ business_ref_id: 700 }];
      prisma.orders.findMany.mockResolvedValue([]);
      await expect(run('vendix.order.create', { items: [ITEMS[1]] })).resolves.toMatchObject({ record_id: 801 });
    });

    it('a quotation that corrects the last one goes to a person; one of other products is created (review r3 M1)', async () => {
      marks = [{ business_ref_id: 600 }];
      prisma.quotations = {
        findMany: jest.fn(async () => [
          {
            id: 600,
            quotation_number: 'COT-600',
            grand_total: '20000',
            notes: null,
            internal_notes: null,
            quotation_items: [{ product_id: 7, product_variant_id: null, quantity: 2, notes: null }],
          },
        ]),
      };
      for (const items of [[{ product_id: 7, quantity: 3 }], [{ product_id: 7, quantity: 1 }], ITEMS]) {
        await expect(run('vendix.quotation.create', { items })).rejects.toBeInstanceOf(WorkflowNeedsPersonError);
      }
      expect(quotations.create).not.toHaveBeenCalled();
      await expect(run('vendix.quotation.create', { items: [ITEMS[1]] })).resolves.toMatchObject({ record_id: 601 });
    });

    it('the same data written another way is still the same order', async () => {
      marks = [{ business_ref_id: 700 }];
      await expect(
        run('vendix.order.create', {
          items: ITEMS,
          contact_name: 'ana wa',
          contact_phone: '300 111 2233',
          delivery_address: 'calle 10 #5-20',
          payment_method: 'nequi',
        }),
      ).resolves.toMatchObject({ record_id: 700 });
    });

    it.each([
      ['another address', { items: ITEMS, delivery_address: 'Calle 9' }, /dirección/],
      ['another contact', { items: ITEMS, contact_name: 'Luis' }, /contacto/],
      ['another phone', { items: ITEMS, contact_phone: '3009998877' }, /contacto/],
      ['another payment', { items: ITEMS, payment_method: 'Efectivo' }, /medio de pago/],
      ['picking it up', { items: ITEMS, delivery_type: 'pickup' }, /entrega/],
      ['a new note', { items: ITEMS, notes: 'para mi vecino' }, /nota/],
      ['another note of a product', { items: [{ ...ITEMS[0], notes: 'con cebolla' }, ITEMS[1]] }, /notas de los productos/],
    ])('the same products with %s: a person decides, never «done» (review r2 M3)', async (_name, map, message) => {
      marks = [{ business_ref_id: 700 }];
      const failed = run('vendix.order.create', map);
      await expect(failed).rejects.toBeInstanceOf(WorkflowNeedsPersonError);
      await expect(failed).rejects.toThrow(message);
      await expect(failed).rejects.toThrow('ORD-700');
      expect(orders.create).not.toHaveBeenCalled();
    });

    it.each([
      ['a product that is not active', { items: [{ product_id: 99, quantity: 1 }] }, /99/],
      ['a service that is booked', { items: [{ product_id: 9, quantity: 1 }] }, /agenda/],
      ['a product sold by weight', { items: [{ product_id: 10, quantity: 1 }] }, /peso/],
      ['a product without its variant', { items: [{ product_id: 11, quantity: 1 }] }, /70 = M; 71 = L/],
      ['a delivery without address', { items: ITEMS, delivery_type: 'home_delivery' }, /dirección/],
    ])('refuses %s and creates nothing', async (_name, map, message) => {
      const failed = run('vendix.order.create', map);
      await expect(failed).rejects.toBeInstanceOf(WorkflowActionInputError);
      await expect(failed).rejects.toThrow(message);
      expect(orders.create).not.toHaveBeenCalled();
    });

    it('a product sold by weight needs a person: the AI cannot fix it by asking', async () => {
      await expect(run('vendix.order.create', { items: [{ product_id: 10, quantity: 1 }] })).rejects.toBeInstanceOf(
        WorkflowNeedsPersonError,
      );
    });

    describe('options of a product (never created for less than it costs)', () => {
      const group = (over: Record<string, unknown> = {}) => ({
        name: 'Adiciones',
        is_required: false,
        min_select: 0,
        options: [
          { name: 'Tocineta', price_delta: '4000' },
          { name: 'Salsa de la casa', price_delta: '0' },
        ],
        ...over,
      });
      const order = (notes?: string, extra: Record<string, unknown> = {}) =>
        run('vendix.order.create', { items: [{ product_id: 7, quantity: 1, ...(notes && { notes }) }], ...extra });

      it.each([
        ['a mandatory choice', { name: 'Bebida', is_required: true }, undefined, {}, /Bebida/],
        ['a minimum to choose', { name: 'Bebida', min_select: 1 }, undefined, {}, /Bebida/],
        ['an addition with a price', {}, 'con adición de tocineta', {}, /Tocineta/],
        ['the addition in the general note', {}, undefined, { notes: 'una con tocinetas' }, /Tocineta/],
      ])('%s goes to a person', async (_name, over, notes, extra, message) => {
        groups = [group(over)];
        const failed = order(notes, extra);
        await expect(failed).rejects.toBeInstanceOf(WorkflowNeedsPersonError);
        await expect(failed).rejects.toThrow(message);
        expect(orders.create).not.toHaveBeenCalled();
      });

      it.each([undefined, 'sin tocineta', 'con salsa de la casa', 'bien cocida'])('«%s» costs nothing more: it is created', async (notes) => {
        groups = [group()];
        await expect(order(notes)).resolves.toMatchObject({ record_id: 801 });
      });

      it('a store that does not use options sells it as it is', async () => {
        groups = [group({ is_required: true })];
        productOptions.isEnabled.mockResolvedValue(false);
        await expect(order()).resolves.toMatchObject({ record_id: 801 });
      });

      it('the quotation follows the same rule', async () => {
        groups = [group()];
        await expect(
          run('vendix.quotation.create', { items: [{ product_id: 7, quantity: 1, notes: 'con tocineta' }] }),
        ).rejects.toBeInstanceOf(WorkflowNeedsPersonError);
        expect(quotations.create).not.toHaveBeenCalled();
      });
    });

    it('the same quotation a moment later is the one already created', async () => {
      marks = [{ business_ref_id: 600 }];
      prisma.quotations = {
        findMany: jest.fn(async () => [
          {
            id: 600,
            quotation_number: 'COT-600',
            grand_total: '23000',
            quotation_items: [
              { product_id: 7, product_variant_id: null, quantity: 2, notes: 'sin cebolla' },
              { product_id: 8, product_variant_id: null, quantity: 1, notes: null },
            ],
          },
        ]),
      };
      await expect(run('vendix.quotation.create', { items: ITEMS })).resolves.toMatchObject({
        record_id: 600,
        receipt: { kind: 'quotation', number: 'COT-600', already_created: true },
      });
      expect(quotations.create).not.toHaveBeenCalled();
    });

    it('the same quotation with another note goes to a person', async () => {
      marks = [{ business_ref_id: 600 }];
      prisma.quotations = {
        findMany: jest.fn(async () => [
          {
            id: 600,
            quotation_number: 'COT-600',
            grand_total: '20000',
            notes: 'Contacto: Ana WA · +573001112233',
            internal_notes: null,
            quotation_items: [{ product_id: 7, product_variant_id: null, quantity: 2, notes: null }],
          },
        ]),
      };
      await expect(
        run('vendix.quotation.create', { items: [{ product_id: 7, quantity: 2 }], notes: 'para el sábado' }),
      ).rejects.toBeInstanceOf(WorkflowNeedsPersonError);
      expect(quotations.create).not.toHaveBeenCalled();
    });

    it('creates the quotation with every product', async () => {
      await expect(run('vendix.quotation.create', { items: ITEMS })).resolves.toMatchObject({
        record_id: 601,
        receipt: { kind: 'quotation', number: 'COT-601', total: 23000 },
      });
      expect(quotations.create.mock.calls[0][0].items).toHaveLength(2);
    });

    it('a note that fails does not undo the order', async () => {
      conversations.addSystemNote.mockRejectedValue(new Error('x'));
      await expect(run('vendix.order.create', { items: ITEMS })).resolves.toMatchObject({ record_id: 801, noted: false });
    });
  });

  describe('vendix.order.create (Vender)', () => {
    it('QUI-1533: inside a WhatsApp chat, the order and the quotation come from WhatsApp', async () => {
      fromChat(9);
      await run('vendix.order.create', { product_id: '7', quantity: '1' });
      await run('vendix.quotation.create', { product_id: '7', quantity: '1' });
      expect(orders.create.mock.calls[0][0]).toMatchObject({ channel: 'whatsapp' });
      expect(quotations.create.mock.calls[0][0]).toMatchObject({ channel: 'whatsapp' });
    });

    it('QUI-1533: a subflow of a WhatsApp chat also sells from WhatsApp', async () => {
      fromChat(3);
      prisma.workflow_instances.findFirst.mockImplementation(async ({ where }) => ({
        parent_instance_id: where.id === 9 ? 3 : null,
      }));
      await run('vendix.order.create', { product_id: '7', quantity: '1' });
      expect(orders.create.mock.calls[0][0]).toMatchObject({ channel: 'whatsapp' });
    });

    it('sells one line at the shelf price as the publisher, through the orders service', async () => {
      const result = await run('vendix.order.create', {
        product_id: '7',
        quantity: '3',
        customer_id: '12',
        notes: 'Pedido por WhatsApp',
      });
      expect(result).toEqual({ record_id: 801 });
      expect(prisma.products.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 7 } }),
      );
      expect(orders.create).toHaveBeenCalledWith(
        {
          customer_id: 12,
          notes: 'Pedido por WhatsApp',
          subtotal: 150000,
          total_amount: 150000,
          items: [
            {
              product_id: 7,
              product_name: 'Camiseta',
              quantity: 3,
              unit_price: 50000,
              total_price: 150000,
            },
          ],
        },
        { id: 5 },
        { enforcePriceOverridePermission: true, created_by_flow: true },
      );
      expect(orders.create.mock.calls[0][0]).toBeInstanceOf(CreateOrderDto);
      expect(orders.create.mock.calls[0][0].items[0].is_price_overridden).toBeUndefined();
      expectPublisherContext(0);
      expectPublisherContext(1);
    });

    it('uses the variant price and name, and a declared unit price wins', async () => {
      await run('vendix.order.create', { product_id: '7', product_variant_id: '70', quantity: '2' });
      expect(prisma.product_variants.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 70, product_id: 7 } }),
      );
      expect(orders.create.mock.calls[0][0]).toMatchObject({
        subtotal: 110000,
        items: [{ product_variant_id: 70, product_name: 'Camiseta - Talla M', unit_price: 55000 }],
      });

      await run('vendix.order.create', { product_id: '7', quantity: '2', unit_price: '45000' });
      expect(orders.create.mock.calls[1][0]).toMatchObject({
        total_amount: 90000,
        items: [{ unit_price: 45000, total_price: 90000 }],
      });
    });

    it('marks a declared price as an edited price of the flow and lets the domain apply the POS override rule', async () => {
      await run('vendix.order.create', { product_id: '7', quantity: '2', unit_price: '45000' });
      const [dto, user, options] = orders.create.mock.calls[0];
      expect(dto.items[0]).toMatchObject({
        unit_price: 45000,
        is_price_overridden: true,
        price_override_reason: 'Precio indicado por el flujo FLU-000001',
      });
      expect(user).toEqual({ id: 5 });
      expect(options).toEqual({ enforcePriceOverridePermission: true, created_by_flow: true });
    });

    it('rejects an order the orders DTO would reject (validated like the screen route)', async () => {
      prisma.products.findFirst.mockResolvedValueOnce({
        name: 'x'.repeat(300),
        base_price: '1000',
        product_type: 'physical',
        is_on_sale: false,
        sale_price: null,
        service_pricing_type: null,
        service_duration_minutes: null,
      });
      await expect(run('vendix.order.create', { product_id: '7', quantity: '1' })).rejects.toBeInstanceOf(
        WorkflowActionInputError,
      );
      expect(orders.create).not.toHaveBeenCalled();
    });

    it('rejects a product of another store or a variant of another product (no sale)', async () => {
      prisma.products.findFirst.mockResolvedValueOnce(null);
      await expect(run('vendix.order.create', { product_id: '99', quantity: '1' })).rejects.toBeInstanceOf(
        WorkflowActionInputError,
      );
      prisma.product_variants.findFirst.mockResolvedValueOnce(null);
      await expect(
        run('vendix.order.create', { product_id: '7', product_variant_id: '5', quantity: '1' }),
      ).rejects.toBeInstanceOf(WorkflowActionInputError);
      expect(orders.create).not.toHaveBeenCalled();
    });

    it('rejects a quantity below 1 and a missing product before touching the store', async () => {
      await expect(run('vendix.order.create', { product_id: '7', quantity: '0' })).rejects.toBeInstanceOf(
        WorkflowActionInputError,
      );
      await expect(run('vendix.order.create', { quantity: '1' })).rejects.toBeInstanceOf(
        WorkflowActionInputError,
      );
      expect(prisma.products.findFirst).not.toHaveBeenCalled();
      expect(orders.create).not.toHaveBeenCalled();
    });

    it('lets the domain rejection (no stock) reach the executor unchanged', async () => {
      const shortage = new Error('Sin stock suficiente');
      orders.create.mockRejectedValueOnce(shortage);
      await expect(run('vendix.order.create', { product_id: '7', quantity: '1' })).rejects.toBe(shortage);
    });
  });

  describe('vendix.order.create · customer of the store', () => {
    it('rejects a customer of another store without selling', async () => {
      prisma.store_users.findFirst.mockResolvedValue(null);
      await expect(
        run('vendix.order.create', { product_id: '7', quantity: '1', customer_id: '99' }),
      ).rejects.toThrow(new WorkflowActionInputError('El cliente de la venta no existe en esta tienda.'));
      expect(orders.create).not.toHaveBeenCalled();
    });

    it('does not look up a customer when the sale has none', async () => {
      await run('vendix.order.create', { product_id: '7', quantity: '1' });
      expect(prisma.store_users.findFirst).not.toHaveBeenCalled();
      expect(orders.create).toHaveBeenCalledTimes(1);
    });
  });

  describe('vendix.receivable.register_payment (Cobrar cartera)', () => {
    it('registers the payment as the publisher; record_id is the payment row', async () => {
      const result = await run('vendix.receivable.register_payment', {
        receivable_id: '40',
        amount: '25000.555',
        payment_method: 'cash',
        reference: 'R-1',
      });
      expect(result).toEqual({ record_id: 901 });
      expect(receivables.registerPayment).toHaveBeenCalledWith(
        40,
        {
          amount: 25000.56,
          payment_method: 'cash',
          reference: 'R-1',
          notes: 'Registrado por el flujo FLU-000001',
        },
        5,
      );
      expectPublisherContext();
    });

    it('rejects an amount of zero without calling the service', async () => {
      await expect(
        run('vendix.receivable.register_payment', { receivable_id: '40', amount: '0' }),
      ).rejects.toBeInstanceOf(WorkflowActionInputError);
      expect(receivables.registerPayment).not.toHaveBeenCalled();
    });

    it.each([
      ['credit_sale', { ticket_cobro: { order_id: 71, invoice: false } }],
      ['order', { ticket_cobro: { order_id: 71, invoice: false } }],
      ['manual', {}],
    ])('a %s receivable says which order it charged only when it is a sale', async (source_type, ticket) => {
      receivables.registerPayment.mockResolvedValueOnce({ payment: { id: 901 }, ar: { id: 40, source_type, source_id: 71 } });
      await expect(
        run('vendix.receivable.register_payment', { receivable_id: '40', amount: '1000', payment_method: 'cash' }),
      ).resolves.toEqual({ record_id: 901, ...ticket });
    });

    it('fails with the domain message when the store requires an open cash session', async () => {
      const noSession = new Error('Debes abrir una sesión de caja');
      receivables.registerPayment.mockRejectedValueOnce(noSession);
      await expect(
        run('vendix.receivable.register_payment', { receivable_id: '40', amount: '1000', payment_method: 'cash' }),
      ).rejects.toBe(noSession);
    });
  });
  describe('vendix.quotation.create (QUI-1225 F3)', () => {
    it('quotes one line at the shelf price as the publisher, destination sale', async () => {
      const result = await run('vendix.quotation.create', {
        product_id: '7',
        quantity: '3',
        customer_id: '12',
        valid_until: '2026-12-31',
        notes: 'Para el lunes',
      });
      expect(result).toEqual({ record_id: 601 });
      const dto = quotations.create.mock.calls[0][0];
      expect(dto).toBeInstanceOf(CreateQuotationDto);
      expect({ ...dto, items: dto.items.map((i: object) => ({ ...i })) }).toEqual({
        destination: 'sale',
        customer_id: 12,
        valid_until: '2026-12-31',
        notes: 'Para el lunes',
        items: [
          { product_id: 7, product_name: 'Camiseta', quantity: 3, unit_price: 50000, total_price: 150000 },
        ],
      });
      expectPublisherContext(1);
    });

    it('uses the variant and a declared unit price', async () => {
      await run('vendix.quotation.create', {
        product_id: '7',
        product_variant_id: '70',
        quantity: '2',
        unit_price: '45000.555',
      });
      expect(quotations.create.mock.calls[0][0].items[0]).toMatchObject({
        product_variant_id: 70,
        product_name: 'Camiseta - Talla M',
        unit_price: 45000.56,
        total_price: 90001.12,
      });
    });

    it('rejects invalid input without calling the service', async () => {
      for (const map of [
        { product_id: '7', quantity: '0' },
        { product_id: '', quantity: '1' },
        { product_id: '7', quantity: '1', valid_until: '31/12/2026' },
      ]) {
        await expect(run('vendix.quotation.create', map)).rejects.toBeInstanceOf(
          WorkflowActionInputError,
        );
      }
      expect(quotations.create).not.toHaveBeenCalled();
    });

    it('rejects a customer of another store without quoting (users is global)', async () => {
      prisma.store_users.findFirst.mockResolvedValue(null);
      await expect(
        run('vendix.quotation.create', { product_id: '7', quantity: '1', customer_id: '99' }),
      ).rejects.toThrow(new WorkflowActionInputError('El cliente de la cotización no existe en esta tienda.'));
      expect(prisma.store_users.findFirst).toHaveBeenCalledWith({
        where: { user_id: 99 },
        select: { id: true },
      });
      expect(quotations.create).not.toHaveBeenCalled();
    });

    it('lets a domain error propagate', async () => {
      quotations.create.mockRejectedValue(new Error('Sin contexto de tienda'));
      await expect(run('vendix.quotation.create', { product_id: '7', quantity: '1' })).rejects.toThrow(
        'Sin contexto de tienda',
      );
    });
  });

  describe('vendix.quotation.convert_to_order (QUI-1225 F3)', () => {
    it('converts as the publisher and returns the order created', async () => {
      const result = await run('vendix.quotation.convert_to_order', { quotation_id: '601' });
      expect(result).toEqual({ record_id: 802 });
      expect(quotations.convertToOrder).toHaveBeenCalledWith(601);
      expectPublisherContext(0);
    });

    it('fails when the service returns no order', async () => {
      quotations.convertToOrder.mockResolvedValue({ id: 601, converted_order_id: null });
      await expect(run('vendix.quotation.convert_to_order', { quotation_id: '601' })).rejects.toThrow(
        'returned no id',
      );
    });

    it('QUI-1533: inside a WhatsApp chat, the order comes from WhatsApp', async () => {
      fromChat(9);
      await run('vendix.quotation.convert_to_order', { quotation_id: '601' });
      expect(quotations.convertToOrder).toHaveBeenCalledWith(601, { channel: 'whatsapp' });
    });

    it('rejects an empty id and lets a domain error propagate', async () => {
      await expect(run('vendix.quotation.convert_to_order', {})).rejects.toBeInstanceOf(
        WorkflowActionInputError,
      );
      expect(quotations.convertToOrder).not.toHaveBeenCalled();
      quotations.convertToOrder.mockRejectedValue(new Error('La cotización no está aceptada'));
      await expect(run('vendix.quotation.convert_to_order', { quotation_id: '601' })).rejects.toThrow(
        'La cotización no está aceptada',
      );
    });
  });

  describe('vendix.order.apply_coupon (QUI-1225 F3)', () => {
    it('applies the code through the orders service as the publisher', async () => {
      const result = await run('vendix.order.apply_coupon', { order_id: '801', coupon_code: ' verano10 ' });
      expect(result).toEqual({ record_id: 801 });
      const [orderId, dto] = orders.applyOrderCoupon.mock.calls[0];
      expect(orderId).toBe(801);
      expect(dto).toBeInstanceOf(ApplyOrderCouponDto);
      expect(dto.coupon_code).toBe('VERANO10');
      expectPublisherContext(0);
    });

    it('rejects an empty code or order without calling the service', async () => {
      for (const map of [{ order_id: '801', coupon_code: '  ' }, { order_id: '', coupon_code: 'X' }]) {
        await expect(run('vendix.order.apply_coupon', map)).rejects.toBeInstanceOf(
          WorkflowActionInputError,
        );
      }
      expect(orders.applyOrderCoupon).not.toHaveBeenCalled();
    });

    it('lets the domain refuse a paid order', async () => {
      orders.applyOrderCoupon.mockRejectedValue(new Error('La venta ya está pagada'));
      await expect(run('vendix.order.apply_coupon', { order_id: '801', coupon_code: 'X1' })).rejects.toThrow(
        'La venta ya está pagada',
      );
    });
  });

  describe('vendix.payment_link.create (QUI-1225 F3)', () => {
    it('creates a single-use link in cents and hands url and id to the output map', async () => {
      const result = await actions.handlers['vendix.payment_link.create']!({
        ...ctx({
          name: 'Anticipo',
          amount: '150000.5',
          order_id: '801',
          expires_at: '2026-12-31',
        }),
        output: { link: 'url', link_id: 'id' },
      });
      expect(result).toEqual({
        record_id: 55,
        fields: { link: 'https://checkout.wompi.co/l/abc', link_id: 55 },
        data: { id: 55, url: 'https://checkout.wompi.co/l/abc' },
      });
      const dto = paymentLinks.create.mock.calls[0][0];
      expect(dto).toBeInstanceOf(CreatePaymentLinkDto);
      expect({ ...dto }).toEqual({
        name: 'Anticipo',
        description: 'Anticipo',
        single_use: true,
        collect_shipping: false,
        amount_in_cents: 15000050,
        order_id: 801,
        // End of that day in the store's zone (Bogotá, UTC-5).
        expires_at: '2027-01-01T04:59:59.000Z',
      });
      expectPublisherContext(0);
    });

    it('with a sale just created (remaining_balance 0, no payment) and no amount, charges its grand total', async () => {
      prisma.orders.findFirst.mockImplementation(async () => (
        snapshot(),
        { grand_total: '120000.00', remaining_balance: '0.00', payment_form: '1', payments: [] }
      ));
      await run('vendix.payment_link.create', { name: 'Saldo', order_id: '801' });
      expect(prisma.orders.findFirst).toHaveBeenCalledWith({
        where: { id: 801 },
        select: {
          state: true,
          grand_total: true,
          remaining_balance: true,
          payment_form: true,
          tip_amount: true,
          payments: { select: { id: true, state: true, amount: true, withheld_amount: true } },
          refunds: COMPLETED_REFUNDS_NET_SELECT,
        },
      });
      expect(paymentLinks.create.mock.calls[0][0]).toMatchObject({ order_id: 801, amount_in_cents: 12000000 });
      expectPublisherContext(0);
    });

    it('with a partially paid sale, charges what is left', async () => {
      prisma.orders.findFirst.mockResolvedValueOnce({
        grand_total: '120000.00',
        remaining_balance: '80000.50',
        payment_form: '1',
        payments: [{ state: 'succeeded', amount: '39999.50', withheld_amount: '0' }],
      });
      await run('vendix.payment_link.create', { name: 'Saldo', order_id: '801' });
      expect(paymentLinks.create.mock.calls[0][0]).toMatchObject({ order_id: 801, amount_in_cents: 8000050 });
    });

    it('with a credit sale, charges its receivable balance', async () => {
      prisma.orders.findFirst.mockResolvedValueOnce({
        grand_total: '120000.00',
        remaining_balance: '70000.00',
        payment_form: '2',
        payments: [{ state: 'succeeded', amount: '50000.00', withheld_amount: '0' }],
      });
      await run('vendix.payment_link.create', { name: 'Abono', order_id: '801' });
      expect(paymentLinks.create.mock.calls[0][0]).toMatchObject({ order_id: 801, amount_in_cents: 7000000 });
    });

    it('QUI-1398: the interest a refunded credit sale still owes gets no link', async () => {
      prisma.orders.findFirst.mockResolvedValueOnce({
        state: 'refunded',
        grand_total: '1000000.00',
        remaining_balance: '60000.00',
        payment_form: '2',
        payments: [],
        refunds: [{ state: 'completed', amount: '1000000.00', interest_kept_owed: '60000.00' }],
      });
      await expect(
        run('vendix.payment_link.create', { name: 'X', order_id: '801' }),
      ).rejects.toThrow('se pagan en Cartera');
      expect(paymentLinks.create).not.toHaveBeenCalled();
    });

    it('rejects an amount above the balance, a paid sale and a sale of another store, without Wompi', async () => {
      await expect(
        run('vendix.payment_link.create', { name: 'X', amount: '200000.01', order_id: '801' }),
      ).rejects.toThrow(
        new WorkflowActionInputError(
          'El valor del link (200000.01) supera el saldo pendiente de la venta 801 (200000).',
        ),
      );
      prisma.orders.findFirst.mockResolvedValueOnce({
        grand_total: '120000.00',
        remaining_balance: '0.00',
        payment_form: '1',
        payments: [{ state: 'succeeded', amount: '120000.00', withheld_amount: '0' }],
      });
      await expect(run('vendix.payment_link.create', { name: 'X', order_id: '801' })).rejects.toThrow(
        new WorkflowActionInputError('La venta 801 no tiene saldo pendiente por cobrar.'),
      );
      prisma.orders.findFirst.mockResolvedValueOnce({
        grand_total: '120000.00',
        remaining_balance: '0.00',
        payment_form: '2',
        payments: [{ state: 'succeeded', amount: '120000.00', withheld_amount: '0' }],
      });
      await expect(run('vendix.payment_link.create', { name: 'X', order_id: '801' })).rejects.toThrow(
        new WorkflowActionInputError('La venta 801 no tiene saldo pendiente por cobrar.'),
      );
      prisma.orders.findFirst.mockResolvedValueOnce(null);
      await expect(run('vendix.payment_link.create', { name: 'X', order_id: '999' })).rejects.toThrow(
        new WorkflowActionInputError('La venta del link de pago no existe en esta tienda.'),
      );
      expect(paymentLinks.create).not.toHaveBeenCalled();
    });

    it.each([
      // «Reactivar» needs the balance, so a cancelled credit sale keeps it.
      ['a cancelled credit sale', { state: 'cancelled', payment_form: '2', remaining_balance: '11900.00' }],
      ['a fully refunded credit sale', { state: 'refunded', payment_form: '2', remaining_balance: '11900.00' }],
      ['a cancelled cash sale without payments', { state: 'cancelled', payment_form: '1', remaining_balance: '0.00' }],
      ['a fully refunded cash sale', { state: 'refunded', payment_form: '1', remaining_balance: '11900.00' }],
    ])('refuses %s, with or without an amount, and never reaches Wompi', async (_name, sale) => {
      prisma.orders.findFirst.mockResolvedValue({ grand_total: '11900.00', payments: [], refunds: [], ...sale });
      const refusal = new WorkflowActionInputError('La venta 682 no tiene saldo pendiente por cobrar.');
      await expect(run('vendix.payment_link.create', { name: 'Saldo', order_id: '682' })).rejects.toThrow(refusal);
      await expect(
        run('vendix.payment_link.create', { name: 'Saldo', amount: '5000', order_id: '682' }),
      ).rejects.toThrow(refusal);
      expect(paymentLinks.create).not.toHaveBeenCalled();
    });

    it.each([
      // A reactivated credit sale leaves `cancelled` with its balance intact.
      ['a reactivated credit sale', { state: 'pending_payment', payment_form: '2', remaining_balance: '11900.00', payments: [] }, 1190000],
      ['a finished credit sale still owed', { state: 'finished', payment_form: '2', remaining_balance: '7900.00', payments: [] }, 790000],
      ['an unpaid cash sale', { state: 'created', payment_form: '1', remaining_balance: '0.00', payments: [] }, 1190000],
      [
        'a cash sale with a partial refund',
        {
          state: 'processing',
          payment_form: '1',
          remaining_balance: '4000.00',
          payments: [{ id: 1, state: 'partially_refunded', amount: '7900.00', withheld_amount: '0' }],
        },
        400000,
      ],
      [
        'a credit sale with a partial refund',
        {
          state: 'delivered',
          payment_form: '2',
          remaining_balance: '4000.00',
          payments: [{ id: 1, state: 'partially_refunded', amount: '7900.00', withheld_amount: '0' }],
        },
        400000,
      ],
    ])('keeps charging %s', async (_name, sale, cents) => {
      prisma.orders.findFirst.mockResolvedValue({ grand_total: '11900.00', refunds: [], ...sale });
      await run('vendix.payment_link.create', { name: 'Saldo', order_id: '682' });
      expect(paymentLinks.create.mock.calls[0][0]).toMatchObject({ order_id: 682, amount_in_cents: cents });
    });

    it('leaves the amount null when empty and returns no fields without an output map', async () => {
      const result = await run('vendix.payment_link.create', { name: 'Libre', description: 'Pago libre' });
      expect({ ...paymentLinks.create.mock.calls[0][0] }).toEqual({
        name: 'Libre',
        description: 'Pago libre',
        single_use: true,
        collect_shipping: false,
        amount_in_cents: null,
      });
      expect(result.fields).toEqual({});
    });

    it('rejects a missing name or bad amount; keeps the Wompi-not-configured message', async () => {
      await expect(run('vendix.payment_link.create', { name: '' })).rejects.toBeInstanceOf(
        WorkflowActionInputError,
      );
      await expect(
        run('vendix.payment_link.create', { name: 'X', amount: 'abc' }),
      ).rejects.toBeInstanceOf(WorkflowActionInputError);
      expect(paymentLinks.create).not.toHaveBeenCalled();
      paymentLinks.create.mockRejectedValue(new Error('Wompi no está configurado'));
      await expect(run('vendix.payment_link.create', { name: 'X' })).rejects.toThrow(
        'Wompi no está configurado',
      );
    });
  });
});
