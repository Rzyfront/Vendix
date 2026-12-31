import { DispatchNoteFlowService } from './dispatch-note-flow.service';
import { RequestContextService } from '@common/context/request-context.service';

/**
 * QUI-750 — `dispatch_note.delivered` has two emitters. The canonical one
 * (direct delivery / post-sale) tags its payload with origin
 * 'dispatch_note_flow' so a listener can tell it apart from a route settle.
 */
describe('DispatchNoteFlowService.deliver — dispatch_note.delivered contract (QUI-750)', () => {
  const NOTE = {
    id: 900,
    status: 'confirmed',
    direction: 'outbound',
    store_id: 100,
    order_id: 7777,
    sales_order_id: null as number | null,
    dispatch_number: 'REM-1',
  };

  const build = (couriers?: { recordUse: jest.Mock }) => {
    const prisma = {
      dispatch_notes: {
        findFirst: jest.fn().mockResolvedValue(NOTE),
        update: jest.fn().mockResolvedValue({ ...NOTE, status: 'delivered' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      dispatch_route_stops: {
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn(),
      },
      dispatch_route_stop_history: { create: jest.fn() },
      dispatch_routes: { findFirst: jest.fn(), update: jest.fn() },
      $transaction: jest.fn(),
    };
    prisma.$transaction.mockImplementation((fn: (tx: unknown) => unknown) =>
      fn(prisma),
    );
    const eventEmitter = { emit: jest.fn() };
    const service = new DispatchNoteFlowService(
      prisma as never,
      eventEmitter as never,
      {} as never,
      {} as never,
      {} as never,
      couriers as never,
    );
    jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(9 as never);
    return { service, prisma, eventEmitter };
  };

  afterEach(() => jest.restoreAllMocks());

  it("emits dispatch_note.delivered with the same fields as before plus origin 'dispatch_note_flow'", async () => {
    const { service, prisma, eventEmitter } = build();

    await service.deliver(900, {} as never);

    expect(prisma.dispatch_notes.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 900 },
        data: expect.objectContaining({
          status: 'delivered',
          delivered_by_user_id: 9,
        }),
      }),
    );
    expect(eventEmitter.emit).toHaveBeenCalledTimes(1);
    expect(eventEmitter.emit).toHaveBeenCalledWith('dispatch_note.delivered', {
      dispatch_note_id: 900,
      dispatch_number: 'REM-1',
      store_id: 100,
      sales_order_id: null,
      order_id: 7777,
      origin: 'dispatch_note_flow',
    });
  });

  it('despacho rápido: guarda el nombre usado en la tienda de la remisión', async () => {
    const couriers = { recordUse: jest.fn() };
    await build(couriers).service.deliver(900, { courier_name: 'Juan' } as never);
    expect(couriers.recordUse).toHaveBeenCalledWith(100, 'Juan');
  });

  // QUI-1130 — an off-route delivery releases the note's still-open stop.
  it('releases the open stop of the note on an open planilla in the same transaction', async () => {
    const { service, prisma, eventEmitter } = build();
    prisma.dispatch_route_stops.updateMany.mockResolvedValue({ count: 1 });
    prisma.dispatch_routes.findFirst.mockResolvedValue({
      status: 'dispatched',
    });
    prisma.dispatch_route_stops.findMany.mockResolvedValueOnce([
      {
        id: 55,
        status: 'pending',
        route: {
          id: 12,
          route_number: 'RUT-12',
          is_carrier_route: false,
          driver_user_id: 31,
          is_primary_driver_external: false,
        },
      },
    ]);

    await service.deliver(900, {} as never);

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.dispatch_route_stops.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          dispatch_note_id: 900,
          status: { in: ['pending', 'in_progress'] },
          route: { status: { in: ['draft', 'dispatched', 'in_transit'] } },
        },
      }),
    );
    expect(prisma.dispatch_route_stops.updateMany).toHaveBeenCalledWith({
      where: { id: 55, status: 'pending' },
      data: expect.objectContaining({ status: 'released', result: 'released' }),
    });
    expect(prisma.dispatch_route_stop_history.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        stop_id: 55,
        action: 'note_delivered_off_route',
        from_status: 'pending',
        to_status: 'released',
        released_by: 9,
      }),
    });
    expect(prisma.dispatch_routes.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 12 } }),
    );
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'dispatch_route.carrier_route_updated',
      expect.objectContaining({ route_id: 12, change: 'stop_updated' }),
    );
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'dispatch_note.delivered',
      expect.objectContaining({ dispatch_note_id: 900 }),
    );
  });

  it('touches no stop when the note is not on an open planilla', async () => {
    const { service, prisma } = build();

    await service.deliver(900, {} as never);

    expect(prisma.dispatch_route_stops.updateMany).not.toHaveBeenCalled();
    expect(prisma.dispatch_route_stop_history.create).not.toHaveBeenCalled();
    expect(prisma.dispatch_routes.update).not.toHaveBeenCalled();
  });

  it('QUI-1396: el segundo de dos toques simultáneos se rechaza y no saca existencias', async () => {
    const { service, prisma, eventEmitter } = build();
    prisma.dispatch_notes.updateMany.mockResolvedValue({ count: 0 });

    await expect(service.deliver(900, {} as never)).rejects.toThrow(
      /Transición de estado inválida/,
    );

    expect(prisma.dispatch_notes.updateMany).toHaveBeenCalledWith({
      where: { id: 900, status: 'confirmed' },
      data: { status: 'delivered' },
    });
    expect(prisma.dispatch_notes.update).not.toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });
});
