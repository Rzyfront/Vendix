import { DispatchNoteFlowService } from './dispatch-note-flow.service';
import { RequestContextService } from '@common/context/request-context.service';

/**
 * QUI-1130 — voiding a remisión releases its still-open planilla stop so it
 * stops reserving the note and blocking the planilla's close.
 */
describe('DispatchNoteFlowService.void — releases the open planilla stop (QUI-1130)', () => {
  const NOTE = {
    id: 901,
    status: 'confirmed',
    direction: 'outbound',
    store_id: 100,
    order_id: 7777,
    sales_order_id: null as number | null,
    dispatch_number: 'REM-2',
  };

  const ROUTE = {
    id: 14,
    route_number: 'RUT-14',
    is_carrier_route: false,
    driver_user_id: 31,
    is_primary_driver_external: false,
  };

  const build = () => {
    const prisma = {
      dispatch_notes: {
        findFirst: jest.fn().mockResolvedValue(NOTE),
        update: jest.fn().mockResolvedValue({ ...NOTE, status: 'voided' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      dispatch_route_stops: {
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      dispatch_route_stop_history: { create: jest.fn() },
      dispatch_routes: {
        findFirst: jest.fn().mockResolvedValue({ status: 'in_transit' }),
        update: jest.fn(),
      },
      $queryRaw: jest.fn().mockResolvedValue([{ locked: true }]),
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
    );
    jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(9 as never);
    return { service, prisma, eventEmitter };
  };

  afterEach(() => jest.restoreAllMocks());

  it('voids the note and releases its in_progress stop with an audit row', async () => {
    const { service, prisma, eventEmitter } = build();
    prisma.dispatch_route_stops.findMany.mockResolvedValueOnce([
      { id: 77, status: 'in_progress', route: ROUTE },
    ]);

    await service.void(901, { void_reason: 'Cliente canceló' } as never);

    expect(prisma.dispatch_notes.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 901 },
        data: expect.objectContaining({
          status: 'voided',
          void_reason: 'Cliente canceló',
        }),
      }),
    );
    expect(prisma.dispatch_route_stops.updateMany).toHaveBeenCalledWith({
      where: { id: 77, status: 'in_progress' },
      data: expect.objectContaining({ status: 'released', result: 'released' }),
    });
    expect(prisma.dispatch_route_stop_history.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        stop_id: 77,
        action: 'note_voided',
        from_status: 'in_progress',
        to_status: 'released',
        reason: 'Remisión REM-2 anulada: Cliente canceló',
        released_by: 9,
      }),
    });
    expect(prisma.dispatch_routes.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 14 } }),
    );
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'dispatch_route.carrier_route_updated',
      expect.objectContaining({ route_id: 14, change: 'stop_updated' }),
    );
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'dispatch_note.voided',
      expect.objectContaining({
        dispatch_note_id: 901,
        void_reason: 'Cliente canceló',
      }),
    );
  });

  it('skips a stop settled concurrently (conditional write) and writes no audit row', async () => {
    const { service, prisma, eventEmitter } = build();
    prisma.dispatch_route_stops.findMany.mockResolvedValueOnce([
      { id: 78, status: 'pending', route: ROUTE },
    ]);
    prisma.dispatch_route_stops.updateMany.mockResolvedValueOnce({ count: 0 });

    await service.void(901, { void_reason: 'Duplicada' } as never);

    expect(prisma.dispatch_route_stop_history.create).not.toHaveBeenCalled();
    expect(prisma.dispatch_routes.update).not.toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalledWith(
      'dispatch_route.carrier_route_updated',
      expect.anything(),
    );
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      'dispatch_note.voided',
      expect.objectContaining({ dispatch_note_id: 901 }),
    );
  });

  it('keeps the void unchanged when the note is on no open planilla', async () => {
    const { service, prisma } = build();

    await service.void(901, { void_reason: 'Error' } as never);

    expect(prisma.dispatch_notes.update).toHaveBeenCalledTimes(1);
    expect(prisma.dispatch_route_stops.updateMany).not.toHaveBeenCalled();
    expect(prisma.dispatch_routes.update).not.toHaveBeenCalled();
    // Una salida no pasa por el candado de la recepción.
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  /** QUI-1396 — anular una entrada que otra persona está recibiendo. */
  describe('entrada', () => {
    const inbound = { ...NOTE, direction: 'inbound' };

    it('mientras se recibe, avisa y no cambia nada', async () => {
      const { service, prisma, eventEmitter } = build();
      prisma.dispatch_notes.findFirst.mockResolvedValue(inbound);
      prisma.$queryRaw.mockResolvedValue([{ locked: false }]);

      await expect(
        service.void(901, { void_reason: 'Error' } as never),
      ).rejects.toMatchObject({ errorCode: 'DSP_RECEIVE_IN_PROGRESS_001' });

      expect(prisma.dispatch_notes.updateMany).not.toHaveBeenCalled();
      expect(prisma.dispatch_notes.update).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('si nadie la recibe, se anula como siempre', async () => {
      const { service, prisma, eventEmitter } = build();
      prisma.dispatch_notes.findFirst.mockResolvedValue(inbound);

      await service.void(901, { void_reason: 'Error' } as never);

      expect(prisma.dispatch_notes.update).toHaveBeenCalledTimes(1);
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        'dispatch_note.voided',
        expect.objectContaining({ dispatch_note_id: 901 }),
      );
    });
  });
});
