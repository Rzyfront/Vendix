import { ProductionSseService } from './production-sse.service';

describe('ProductionSseService (QUI-1002)', () => {
  const payload = (store_id: number, id = 1) =>
    ({
      type: 'production_order.updated',
      store_id,
      id,
      order_id: null,
      status: 'draft',
      started_at: null,
      produced_at: null,
      estimated_minutes: null,
    }) as any;

  it('pushes the event of a store only to that store subscribers', () => {
    const service = new ProductionSseService();
    const a: unknown[] = [];
    const b: unknown[] = [];
    service.getOrCreate(1).subscribe((e) => a.push(e));
    service.getOrCreate(2).subscribe((e) => b.push(e));

    service.onProductionOrderUpdated(payload(1, 10));

    expect(a).toEqual([payload(1, 10)]);
    expect(b).toEqual([]);
  });

  it('ignores events when nobody listens to that store', () => {
    const service = new ProductionSseService();
    expect(() => service.onProductionOrderUpdated(payload(9))).not.toThrow();
  });

  it('keeps the shared subject alive until the last subscriber unsubscribes', () => {
    const service = new ProductionSseService();
    const seen: unknown[] = [];
    service.getOrCreate(1).subscribe((e) => seen.push(e));
    service.getOrCreate(1);
    service.unsubscribe(1);
    service.onProductionOrderUpdated(payload(1, 3));
    expect(seen).toHaveLength(1);

    service.unsubscribe(1);
    service.onProductionOrderUpdated(payload(1, 4));
    expect(seen).toHaveLength(1);
  });

  it('QUI-1013 r1: with a filter the stream only sends the accepted events (Planta, restricted user)', async () => {
    const service = new ProductionSseService();
    const req = { on: jest.fn() };
    const seen: string[] = [];
    const sub = service
      .stream(1, req, Promise.resolve((p) => p.plant_id === 2))
      .subscribe((e) => seen.push(e.data));
    await Promise.resolve();
    await Promise.resolve();

    service.onProductionOrderUpdated({ ...payload(1, 10), plant_id: 1 });
    service.onProductionOrderUpdated({ ...payload(1, 11), plant_id: 2 });
    service.onProductionOrderUpdated({ ...payload(1, 12), plant_id: null });

    expect(seen.map((d) => JSON.parse(d).id)).toEqual([11]);
    expect(req.on).toHaveBeenCalledWith('close', expect.any(Function));
    sub.unsubscribe();
  });

  it('without a filter the stream sends every event of the store (Producción)', () => {
    const service = new ProductionSseService();
    const seen: string[] = [];
    const sub = service.stream(1, { on: jest.fn() }).subscribe((e) => seen.push(e.data));
    service.onProductionOrderUpdated({ ...payload(1, 10), plant_id: 1 });
    service.onProductionOrderUpdated(payload(1, 11));
    expect(seen).toHaveLength(2);
    sub.unsubscribe();
  });
});
