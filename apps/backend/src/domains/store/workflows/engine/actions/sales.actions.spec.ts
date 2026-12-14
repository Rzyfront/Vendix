import { RequestContextService } from '@common/context/request-context.service';
import { WorkflowInstanceRow } from '../workflow-engine.types';
import { CreateOrderDto } from '../../../orders/dto/create-order.dto';
import { WorkflowSalesActions } from './sales.actions';
import { WorkflowActionContext, WorkflowActionInputError } from './workflow-action.types';

const PERMISSIONS = ['store:orders:create', 'store:accounts_receivable:payment'];

describe('WorkflowSalesActions (QUI-1225 F1)', () => {
  let seen: Array<Record<string, unknown> | undefined>;
  const snapshot = () => {
    seen.push(RequestContextService.getContext() as unknown as Record<string, unknown>);
  };
  const prisma = {
    products: { findFirst: jest.fn() },
    product_variants: { findFirst: jest.fn() },
  };
  const orders = { create: jest.fn() };
  const receivables = { registerPayment: jest.fn() };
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
    actions = new WorkflowSalesActions(prisma as never, orders as never, receivables as never);
  });

  const expectPublisherContext = (i = 0) =>
    expect(seen[i]).toMatchObject({ store_id: 1, organization_id: 2, user_id: 5, is_owner: false });

  it('registers «Vender» and «Cobrar cartera»', () => {
    expect(Object.keys(actions.handlers).sort()).toEqual(
      ['vendix.order.create', 'vendix.receivable.register_payment'].sort(),
    );
  });

  describe('vendix.order.create (Vender)', () => {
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
        { enforcePriceOverridePermission: true },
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
      expect(options).toEqual({ enforcePriceOverridePermission: true });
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

    it('fails with the domain message when the store requires an open cash session', async () => {
      const noSession = new Error('Debes abrir una sesión de caja');
      receivables.registerPayment.mockRejectedValueOnce(noSession);
      await expect(
        run('vendix.receivable.register_payment', { receivable_id: '40', amount: '1000' }),
      ).rejects.toBe(noSession);
    });
  });
});
