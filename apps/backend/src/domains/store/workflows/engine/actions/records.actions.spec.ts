import { RequestContextService } from '@common/context/request-context.service';
import { WorkflowInstanceRow } from '../workflow-engine.types';
import {
  WorkflowRecordsActions,
  recordsOutput,
  stockOutput,
} from './records.actions';
import { WorkflowActionContext, WorkflowActionInputError } from './workflow-action.types';

const PERMISSIONS = ['store:customers:read'];

describe('WorkflowRecordsActions (QUI-1225 F3)', () => {
  let seen: Array<Record<string, unknown> | undefined>;
  const snapshot = () => {
    seen.push(RequestContextService.getContext() as unknown as Record<string, unknown>);
  };
  const prisma = { products: { findFirst: jest.fn() }, product_variants: { findFirst: jest.fn() } };
  const customers = { findAll: jest.fn() };
  const products = { findAll: jest.fn() };
  const orders = { findAll: jest.fn() };
  const suppliers = { findAll: jest.fn() };
  const stockLevels = { findByProduct: jest.fn() };
  let actions: WorkflowRecordsActions;

  const ctx = (
    map: Record<string, unknown>,
    output?: Record<string, string>,
  ): WorkflowActionContext => ({
    instance: { id: 9, store_id: 1, organization_id: 2, reference: 'FLU-000001' } as unknown as WorkflowInstanceRow,
    map,
    output,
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
  const run = (
    action: keyof WorkflowRecordsActions['handlers'],
    map: Record<string, unknown>,
    output?: Record<string, string>,
  ) => actions.handlers[action]!(ctx(map, output));

  beforeEach(() => {
    jest.resetAllMocks();
    seen = [];
    prisma.products.findFirst.mockResolvedValue({ id: 30 });
    prisma.product_variants.findFirst.mockResolvedValue({ id: 1 });
    customers.findAll.mockImplementation(async () => (snapshot(), {
      data: [
        { id: 7, first_name: 'Ana', last_name: 'Ruiz', legal_name: null, email: 'ana@x.co', phone: '300', document_number: '123', password: 'secret' },
        { id: 8, first_name: null, last_name: null, legal_name: 'Acme SAS', email: null, phone: null, document_number: '900' },
      ],
    }));
    products.findAll.mockImplementation(async () => (snapshot(), {
      data: [{ id: 30, name: 'Camiseta', sku: 'CAM-1', final_price: 59500, base_price: 50000, stock_quantity: 12, cost_price: 20000 }],
    }));
    orders.findAll.mockImplementation(async () => (snapshot(), {
      data: [
        { id: 801, order_number: 'ORD-1', state: 'processing', grand_total: '100.00', total_paid: '40', customer_id: 7, created_at: new Date('2026-03-04T10:00:00Z') },
        { id: 802, order_number: 'ORD-2', state: 'finished', grand_total: '50', total_paid: '50', customer_id: null, created_at: '2026-03-05T10:00:00Z' },
        { id: 803, order_number: 'ORD-3', state: 'created', grand_total: '10', total_paid: '0', customer_id: null, created_at: null },
      ],
    }));
    suppliers.findAll.mockImplementation(async () => (snapshot(), {
      data: [{ id: 3, name: 'Proveedor', tax_id: '800', email: 'p@x.co', phone: '601', addresses: [], notes: 'interno' }],
    }));
    stockLevels.findByProduct.mockImplementation(async () => (snapshot(), [
      { product_variant_id: null, quantity_available: 99, quantity_on_hand: 99, quantity_reserved: 0 },
      { product_variant_id: 1, quantity_available: 4, quantity_on_hand: 6, quantity_reserved: 2 },
      { product_variant_id: 1, quantity_available: 1, quantity_on_hand: 1, quantity_reserved: 0 },
      { product_variant_id: 2, quantity_available: 10, quantity_on_hand: 10, quantity_reserved: 0 },
    ]));
    actions = new WorkflowRecordsActions(
      prisma as never,
      customers as never,
      products as never,
      orders as never,
      suppliers as never,
      stockLevels as never,
    );
  });

  const expectPublisherContext = () =>
    expect(seen[0]).toMatchObject({ store_id: 1, organization_id: 2, user_id: 5, is_owner: false });

  it('registers the five finders', () => {
    expect(Object.keys(actions.handlers).sort()).toEqual(
      [
        'vendix.customer.find',
        'vendix.product.find',
        'vendix.order.find',
        'vendix.supplier.find',
        'vendix.inventory.get_stock',
      ].sort(),
    );
  });

  describe('vendix.customer.find', () => {
    it('searches as the publisher and projects safe columns; the document reaches fields but not the AI (r2 H11)', async () => {
      const result = await run(
        'vendix.customer.find',
        { search: 'ana', tag_id: '4', limit: '3' },
        { doc: 'first.document_number' },
      );
      expect(customers.findAll).toHaveBeenCalledWith(1, { search: 'ana', tag_ids: [4], page: 1, limit: 3 });
      expectPublisherContext();
      expect(result.record_id).toBe(7);
      expect(result.data).toEqual({
        count: 2,
        items: [
          { id: 7, name: 'Ana Ruiz', email: 'ana@x.co', phone: '300' },
          { id: 8, name: 'Acme SAS', email: null, phone: null },
        ],
      });
      expect(result.fields).toEqual({ doc: '123' });
    });

    it('defaults the limit to 5 and caps it at 20', async () => {
      await run('vendix.customer.find', {});
      expect(customers.findAll).toHaveBeenLastCalledWith(1, { page: 1, limit: 5 });
      await run('vendix.customer.find', { limit: '50' });
      expect(customers.findAll).toHaveBeenLastCalledWith(1, { page: 1, limit: 20 });
    });

    it('returns an empty search without record id', async () => {
      customers.findAll.mockResolvedValue({ data: [] });
      const result = await run('vendix.customer.find', { search: 'zz' }, { n: 'count', ids: 'ids', who: 'first.name' });
      expect(result.record_id).toBeNull();
      expect(result.data).toEqual({ count: 0, items: [] });
      expect(result.fields).toEqual({ n: 0, ids: '' });
    });

    it('rejects a non numeric tag', async () => {
      await expect(run('vendix.customer.find', { tag_id: 'abc' })).rejects.toBeInstanceOf(
        WorkflowActionInputError,
      );
      expect(customers.findAll).not.toHaveBeenCalled();
    });
  });

  describe('vendix.product.find', () => {
    it('queries active sellable products with stock and projects price and stock', async () => {
      const result = await run('vendix.product.find', { search: 'cam', category_id: '2', limit: '2' });
      expect(products.findAll).toHaveBeenCalledWith(
        expect.objectContaining({
          search: 'cam',
          category_id: 2,
          state: 'active',
          is_sellable: true,
          include_stock: true,
          page: 1,
          limit: 2,
        }),
      );
      expectPublisherContext();
      expect(result.record_id).toBe(30);
      expect(result.data).toEqual({
        count: 1,
        items: [{ id: 30, name: 'Camiseta', sku: 'CAM-1', price: 59500, stock: 12 }],
      });
    });

    it('defaults the limit to 5 and caps it at 20', async () => {
      await run('vendix.product.find', {});
      expect(products.findAll).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 5 }));
      await run('vendix.product.find', { limit: '99' });
      expect(products.findAll).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 20 }));
    });
  });

  describe('vendix.order.find', () => {
    it('passes the filters to the orders service and projects rows', async () => {
      const result = await run('vendix.order.find', {
        search: 'ORD',
        customer_id: '7',
        status: 'processing',
        date_from: '2026-03-01',
        date_to: '2026-03-31',
        limit: '3',
      });
      expect(orders.findAll).toHaveBeenCalledWith(
        expect.objectContaining({
          search: 'ORD',
          customer_id: 7,
          status: ['processing'],
          date_from: '2026-03-01',
          date_to: '2026-03-31',
          limit: 3,
        }),
      );
      expectPublisherContext();
      expect(result.record_id).toBe(801);
      expect(result.data).toEqual({
        count: 3,
        items: [
          { id: 801, order_number: 'ORD-1', status: 'processing', payment_status: 'partial', grand_total: 100, customer_id: 7, created_at: '2026-03-04' },
          { id: 802, order_number: 'ORD-2', status: 'finished', payment_status: 'paid', grand_total: 50, customer_id: null, created_at: '2026-03-05' },
          { id: 803, order_number: 'ORD-3', status: 'created', payment_status: 'unpaid', grand_total: 10, customer_id: null, created_at: null },
        ],
      });
    });

    it('rejects an unknown status and a bad date', async () => {
      await expect(run('vendix.order.find', { status: 'nope' })).rejects.toBeInstanceOf(WorkflowActionInputError);
      await expect(run('vendix.order.find', { date_from: '04/03/2026' })).rejects.toBeInstanceOf(
        WorkflowActionInputError,
      );
      expect(orders.findAll).not.toHaveBeenCalled();
    });

    it('defaults the limit to 5 and caps it at 20', async () => {
      await run('vendix.order.find', {});
      expect(orders.findAll).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 5 }));
      await run('vendix.order.find', { limit: '21' });
      expect(orders.findAll).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 20 }));
    });
  });

  describe('vendix.supplier.find', () => {
    it('searches as the publisher and hides internal fields', async () => {
      const result = await run('vendix.supplier.find', { search: 'prov', limit: '4' });
      expect(suppliers.findAll).toHaveBeenCalledWith(expect.objectContaining({ search: 'prov', page: 1, limit: 4 }));
      expectPublisherContext();
      expect(result.data).toEqual({
        count: 1,
        items: [{ id: 3, name: 'Proveedor', tax_id: '800', email: 'p@x.co', phone: '601' }],
      });
      expect(result.record_id).toBe(3);
    });

    it('defaults the limit to 5 and caps it at 20', async () => {
      await run('vendix.supplier.find', {});
      expect(suppliers.findAll).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 5 }));
      await run('vendix.supplier.find', { limit: '100' });
      expect(suppliers.findAll).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 20 }));
    });
  });

  describe('vendix.inventory.get_stock', () => {
    it('sums only variant rows when the product has variants and none is given', async () => {
      const result = await run('vendix.inventory.get_stock', { product_id: '30', location_id: '6' });
      expect(prisma.products.findFirst).toHaveBeenCalledWith({ where: { id: 30 }, select: { id: true } });
      expect(stockLevels.findByProduct).toHaveBeenCalledWith(30, expect.objectContaining({ location_id: 6 }));
      expectPublisherContext();
      expect(result.record_id).toBeNull();
      expect(result.data).toEqual({ product_id: 30, available: 15, on_hand: 17, reserved: 2 });
    });

    it('filters by variant and fills declared fields', async () => {
      const result = await run(
        'vendix.inventory.get_stock',
        { product_id: '30', product_variant_id: '1' },
        { disp: 'available', bod: 'on_hand', res: 'reserved', bad: 'nope' },
      );
      expect(result.data).toEqual({ product_id: 30, available: 5, on_hand: 7, reserved: 2 });
      expect(result.fields).toEqual({ disp: 5, bod: 7, res: 2 });
    });

    it('sums base rows when the product has no variants', async () => {
      stockLevels.findByProduct.mockResolvedValue([
        { product_variant_id: null, quantity_available: 3, quantity_on_hand: 4, quantity_reserved: 1 },
      ]);
      const result = await run('vendix.inventory.get_stock', { product_id: '30' });
      expect(result.data).toEqual({ product_id: 30, available: 3, on_hand: 4, reserved: 1 });
    });

    it('returns zeros without stock rows', async () => {
      stockLevels.findByProduct.mockResolvedValue([]);
      const result = await run('vendix.inventory.get_stock', { product_id: '30' });
      expect(result.data).toEqual({ product_id: 30, available: 0, on_hand: 0, reserved: 0 });
    });

    it('review r2 H7: rejects a variant of another product instead of reading 0', async () => {
      prisma.product_variants.findFirst.mockResolvedValue(null);
      await expect(
        run('vendix.inventory.get_stock', { product_id: '30', product_variant_id: '77' }),
      ).rejects.toThrow(new WorkflowActionInputError('La variante 77 no es del producto 30.'));
      expect(prisma.product_variants.findFirst).toHaveBeenCalledWith({
        where: { id: 77, product_id: 30 },
        select: { id: true },
      });
      expect(stockLevels.findByProduct).not.toHaveBeenCalled();
    });

    it('rejects an unknown product with a Spanish message', async () => {
      prisma.products.findFirst.mockResolvedValue(null);
      await expect(run('vendix.inventory.get_stock', { product_id: '99' })).rejects.toThrow(
        'El producto 99 no existe en esta tienda',
      );
      expect(stockLevels.findByProduct).not.toHaveBeenCalled();
    });
  });

  describe('output resolvers', () => {
    const items = [
      { id: 7, name: 'Ana', email: null },
      { id: 8, name: 'Beto', email: 'b@x.co' },
    ];

    it('resolves count, ids, items and first.<column>', () => {
      expect(
        recordsOutput(
          { n: 'count', ids: 'ids', all: 'items', who: 'first.name', mail: 'first.email' },
          items,
        ),
      ).toEqual({ n: 2, ids: '7,8', all: JSON.stringify(items), who: 'Ana', mail: null });
    });

    it('skips first.<column> without rows or without that column', () => {
      expect(recordsOutput({ who: 'first.name' }, [])).toEqual({});
      expect(recordsOutput({ x: 'first.missing', n: 'count' }, items)).toEqual({ n: 2 });
      expect(recordsOutput(undefined, items)).toEqual({});
    });

    it('resolves stock paths and ignores others', () => {
      const totals = { product_id: 1, available: 5, on_hand: 7, reserved: 2 };
      expect(stockOutput({ a: 'available', o: 'on_hand', r: 'reserved', z: 'count' }, totals)).toEqual({
        a: 5,
        o: 7,
        r: 2,
      });
    });
  });
});
