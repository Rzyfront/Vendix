import {
  EmbeddingEventsListener,
  ORDER_COMMIT_WAIT_MS,
} from './embedding-events.listener';

/** QUI-1478: the event only says WHICH record changed; the text is read later. */
describe('EmbeddingEventsListener', () => {
  let listener: EmbeddingEventsListener;
  let queue: { add: jest.Mock; addBulk: jest.Mock };

  beforeEach(() => {
    queue = {
      add: jest.fn().mockResolvedValue({}),
      addBulk: jest.fn().mockResolvedValue([]),
    };
    listener = new EmbeddingEventsListener(queue as any);
  });

  const queued = () => queue.addBulk.mock.calls.flatMap(([jobs]) => jobs);

  it('una edición masiva encola un job por producto, sin repetidos', async () => {
    await listener.handleProductsBulkUpdated({
      store_id: 9,
      product_ids: [1, 2, 2],
    });
    expect(queue.addBulk).toHaveBeenCalledTimes(1);
    expect(queued()).toHaveLength(2);
    expect(queued()[0]).toEqual({
      name: 'embed',
      data: {
        store_id: 9,
        entity_type: 'product',
        entity_id: 1,
        triggered_by_user_id: null,
        source: 'event:products.bulk_updated',
      },
      opts: expect.objectContaining({ attempts: 5 }),
    });
  });

  it('un cambio de cliente también se indexa', async () => {
    const event = { store_id: 9, customer_id: 4 } as any;
    await listener.handleCustomerUpdated(event);
    await listener.handleCustomerContactChanged(event);
    expect(
      queued().map((job) => [job.data.entity_type, job.data.entity_id]),
    ).toEqual([
      ['customer', 4],
      ['customer', 4],
    ]);
  });

  it('una orden espera a que la venta quede guardada; un producto no', async () => {
    await listener.handleOrderCreated({ store_id: 9, order_id: 5 });
    await listener.handleProductCreated({ store_id: 9, product_id: 6 });
    const [order, product] = queued();
    expect(order.opts).toMatchObject({
      attempts: 5,
      delay: ORDER_COMMIT_WAIT_MS,
    });
    expect(product.opts.delay).toBeUndefined();
  });

  it('no encola con la lista vacía ni sin tienda', async () => {
    await listener.handleProductsBulkUpdated({ store_id: 9, product_ids: [] });
    await listener.handleOrderCreated({
      store_id: undefined as any,
      order_id: 1,
    });
    expect(queue.addBulk).not.toHaveBeenCalled();
  });

  it('un error de la cola no se propaga al cambio que lo disparó', async () => {
    queue.addBulk.mockRejectedValue(new Error('redis down'));
    await expect(
      listener.handleProductUpdated({ store_id: 9, product_id: 1 }),
    ).resolves.toBeUndefined();
  });

  it('un documento soporte de la plataforma no indexa el gasto de una tienda con el mismo id', async () => {
    await listener.handleExpenseSettled({
      store_id: 9,
      expense_id: 7,
      expense_kind: 'vendor_support_document',
    });
    expect(queue.addBulk).not.toHaveBeenCalled();
  });
});
