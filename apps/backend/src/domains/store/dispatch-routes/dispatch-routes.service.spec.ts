import { BadRequestException } from '@nestjs/common';
import { DispatchRoutesService } from './dispatch-routes.service';
import { RouteFlowService } from './route-flow/route-flow.service';
import { RequestContextService } from '@common/context/request-context.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RouteNumberGenerator } from './utils/route-number-generator';
import { GeocodingService } from '../../ecommerce/geocoding/geocoding.service';

// Confirmar un borrador entrega sus platos: aquí ninguno los tiene.
const dispatchNoteFlowMock = {
  deliverDraftDishesInTx: jest.fn().mockResolvedValue([]),
  announceKitchen: jest.fn().mockResolvedValue(undefined),
};

describe('DispatchRoutesService — create (route assembly + numbering)', () => {
  let service: DispatchRoutesService;
  let prismaMock: any;
  let routeNumberGeneratorMock: any;
  let eventEmitterMock: any;
  let serviceEmitterMock: any;
  let orderFlowServiceMock: any;
  let routeFlow: RouteFlowService;
  let context: any;

  const STORE_ID = 100;
  const USER_ID = 1;

  const baseDto = (overrides: any = {}) => ({
    driver_user_id: 9,
    is_primary_driver_external: false,
    planned_date: '2026-06-19',
    currency: 'COP',
    stops: [
      { dispatch_note_id: 900, stop_sequence: 1 },
      { dispatch_note_id: 901, stop_sequence: 2 },
    ],
    ...overrides,
  });

  // Two notes that exist and belong to the store; both eligible (confirmed),
  // none prepaid. Carry dispatch_number + order_id so the eligibility error
  // detail and the auto-confirm payload have their fields.
  const buildExistingNotes = () => [
    {
      id: 900,
      store_id: STORE_ID,
      dispatch_number: 'REM-900',
      status: 'confirmed',
      sales_order_id: 5000,
      order_id: 7000,
      grand_total: 200,
      needs_collection: undefined,
      invoice: null,
    },
    {
      id: 901,
      store_id: STORE_ID,
      dispatch_number: 'REM-901',
      status: 'confirmed',
      sales_order_id: 5001,
      order_id: 7001,
      grand_total: 150,
      needs_collection: undefined,
      invoice: null,
    },
  ];

  beforeEach(() => {
    context = {
      store_id: STORE_ID,
      organization_id: 1,
      user_id: USER_ID,
      is_super_admin: false,
    };

    prismaMock = {
      dispatch_routes: {
        create: jest.fn(),
        findFirst: jest.fn(),
        update: jest.fn(),
      },
      dispatch_notes: {
        findMany: jest.fn(),
        update: jest.fn(),
      },
      dispatch_route_stops: {
        findMany: jest.fn(),
        createMany: jest.fn(),
      },
      vehicles: {
        findFirst: jest.fn(),
      },
      orders: { updateMany: jest.fn() },
    };
    // Run the transaction callback with the prismaMock itself as the tx client,
    // so `tx.<model>.<op>` routes to the same jest.fn() the assertions inspect.
    prismaMock.$transaction = jest.fn((cb: any) => cb(prismaMock));

    routeNumberGeneratorMock = {
      generateNextNumber: jest.fn().mockResolvedValue('PLN2606190001'),
    };

    eventEmitterMock = { emit: jest.fn() };

    // Real RouteFlowService so the auto-confirm helpers actually run (they only
    // use the tx + eventEmitter; prisma/cashSettlement/pdfExport are unused by
    // confirmDraftNotesInTx / emitConfirmedNotes).
    routeFlow = new RouteFlowService(
      prismaMock as any,
      eventEmitterMock as any,
      {} as any,
      {} as any,
      orderFlowServiceMock as any,
      dispatchNoteFlowMock as any,
      {} as any,
    );

    jest.spyOn(RequestContextService, 'getContext').mockReturnValue(context);

    service = new DispatchRoutesService(
      prismaMock as any,
      routeNumberGeneratorMock as any,
      {} as any,
      routeFlow,
      (serviceEmitterMock = { emit: jest.fn() }) as any,
    );
  });

  afterEach(() => jest.clearAllMocks());

  it('generates a route_number via the generator and creates the route store-scoped', async () => {
    prismaMock.dispatch_notes.findMany.mockResolvedValue(buildExistingNotes());
    prismaMock.dispatch_route_stops.findMany.mockResolvedValue([]);
    prismaMock.dispatch_routes.create.mockImplementation((args: any) => ({
      id: 1,
      ...args.data,
    }));

    await service.create(baseDto() as any);

    expect(routeNumberGeneratorMock.generateNextNumber).toHaveBeenCalledWith(
      STORE_ID,
    );

    expect(prismaMock.dispatch_routes.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          store_id: STORE_ID,
          route_number: 'PLN2606190001',
          status: 'draft',
          created_by_user_id: USER_ID,
        }),
      }),
    );
  });

  it('despacho rápido: confirmar el borrador entrega sus platos y devuelve la remisión para su tiquete', async () => {
    const [draft, other] = buildExistingNotes() as any[];
    prismaMock.dispatch_notes.findMany.mockResolvedValue([
      { ...draft, status: 'draft', order_id: 55 },
      { ...other, status: 'confirmed', order_id: 56 },
    ]);
    prismaMock.dispatch_route_stops.findMany.mockResolvedValue([]);
    prismaMock.dispatch_routes.create.mockImplementation((args: any) => ({ id: 1, ...args.data }));
    dispatchNoteFlowMock.deliverDraftDishesInTx.mockResolvedValueOnce([70]);

    const route: any = await service.create(baseDto() as any);

    expect(dispatchNoteFlowMock.deliverDraftDishesInTx).toHaveBeenCalledTimes(1);
    expect(dispatchNoteFlowMock.deliverDraftDishesInTx).toHaveBeenCalledWith(prismaMock, {
      id: draft.id,
      order_id: 55,
      store_id: STORE_ID,
    });
    expect(dispatchNoteFlowMock.announceKitchen).toHaveBeenCalledWith([70]);
    expect(route.confirmed_dispatch_notes).toEqual([{ id: draft.id, order_id: 55 }]);
  });

  it('despacho rápido: una reposición anexa en borrador se confirma sin tiquete de la orden', async () => {
    const [draft, other] = buildExistingNotes() as any[];
    // Como la base: solo devuelve los campos pedidos.
    prismaMock.dispatch_notes.findMany.mockImplementation(async ({ select }: any) =>
      [
        { ...draft, status: 'draft', order_id: 55, reason: 'replacement_shipment', related_dispatch_id: 3 },
        { ...other, status: 'confirmed', order_id: 56 },
      ].map((note) =>
        select ? Object.fromEntries(Object.entries(note).filter(([field]) => select[field])) : note,
      ),
    );
    prismaMock.dispatch_route_stops.findMany.mockResolvedValue([]);
    prismaMock.dispatch_routes.create.mockImplementation((args: any) => ({ id: 1, ...args.data }));

    const route: any = await service.create(baseDto() as any);
    expect(route.confirmed_dispatch_notes).toEqual([]);
  });

  it('despacho rápido: dos borradores de la misma orden entregan sus platos a la vez', async () => {
    const [first, second] = buildExistingNotes() as any[];
    prismaMock.dispatch_notes.findMany.mockResolvedValue([
      { ...first, status: 'draft', order_id: 55 },
      { ...second, status: 'draft', order_id: 55 },
    ]);
    prismaMock.dispatch_route_stops.findMany.mockResolvedValue([]);
    prismaMock.dispatch_routes.create.mockImplementation((args: any) => ({ id: 1, ...args.data }));

    const route: any = await service.create(baseDto() as any);

    expect(dispatchNoteFlowMock.deliverDraftDishesInTx).toHaveBeenCalledTimes(1);
    expect(dispatchNoteFlowMock.deliverDraftDishesInTx).toHaveBeenCalledWith(prismaMock, {
      id: first.id, order_id: 55, store_id: STORE_ID, together: [second.id],
    });
    expect(route.confirmed_dispatch_notes).toHaveLength(2);
  });

  it('despacho rápido: si falta un plato en cocina, el borrador no se confirma', async () => {
    const [draft] = buildExistingNotes() as any[];
    prismaMock.dispatch_notes.findMany.mockResolvedValue(
      (buildExistingNotes() as any[]).map((note) => ({ ...note, status: 'draft', order_id: 55 })),
    );
    prismaMock.dispatch_route_stops.findMany.mockResolvedValue([]);
    prismaMock.dispatch_routes.create.mockImplementation((args: any) => ({ id: 1, ...args.data }));
    dispatchNoteFlowMock.deliverDraftDishesInTx.mockRejectedValueOnce(new Error('Falta: Sopa'));

    await expect(service.create(baseDto() as any)).rejects.toThrow('Falta: Sopa');
    expect(prismaMock.dispatch_notes.update).not.toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: draft.id } }),
    );
  });

  it('assembles stops (nested create) for each dispatch_note with computed totals', async () => {
    prismaMock.dispatch_notes.findMany.mockResolvedValue(buildExistingNotes());
    prismaMock.dispatch_route_stops.findMany.mockResolvedValue([]);
    prismaMock.dispatch_routes.create.mockImplementation((args: any) => ({
      id: 1,
      ...args.data,
    }));

    await service.create(baseDto() as any);

    const createArg = prismaMock.dispatch_routes.create.mock.calls[0][0];
    const stopsCreate = createArg.data.stops.create;

    // One stop per dispatch_note.
    expect(stopsCreate).toHaveLength(2);
    expect(stopsCreate.map((s: any) => s.dispatch_note_id).sort()).toEqual([
      900, 901,
    ]);
    // Neither note is prepaid → total_to_collect = 200 + 150.
    expect(createArg.data.total_to_collect).toBe(350);
    expect(createArg.data.total_prepaid).toBe(0);
    // Every stop starts with zeroed collection fields.
    for (const stop of stopsCreate) {
      expect(stop.is_prepaid).toBe(false);
      expect(stop.collected_amount).toBe(0);
    }
  });

  it('marks a stop as prepaid when its dispatch_note invoice has a payment_date', async () => {
    const notes = buildExistingNotes();
    notes[0].invoice = { id: 1, status: 'paid', payment_date: new Date() } as any;
    prismaMock.dispatch_notes.findMany.mockResolvedValue(notes);
    prismaMock.dispatch_route_stops.findMany.mockResolvedValue([]);
    prismaMock.dispatch_routes.create.mockImplementation((args: any) => ({
      id: 1,
      ...args.data,
    }));

    await service.create(baseDto() as any);

    const createArg = prismaMock.dispatch_routes.create.mock.calls[0][0];
    const prepaidStop = createArg.data.stops.create.find(
      (s: any) => s.dispatch_note_id === 900,
    );
    expect(prepaidStop.is_prepaid).toBe(true);
    // Prepaid note (200) excluded from total_to_collect; only note 901 (150) counts.
    expect(createArg.data.total_to_collect).toBe(150);
    expect(createArg.data.total_prepaid).toBe(200);
  });

  it('QUI-1130: a note whose previous stop was rejected or released can be planned again', async () => {
    prismaMock.dispatch_notes.findMany.mockResolvedValue(buildExistingNotes());
    prismaMock.dispatch_route_stops.findMany.mockResolvedValue([
      { dispatch_note_id: 900, status: 'rejected', route: { status: 'in_transit' } },
      { dispatch_note_id: 901, status: 'released', route: { status: 'closed' } },
    ]);
    prismaMock.dispatch_routes.create.mockImplementation((args: any) => ({
      id: 1,
      ...args.data,
    }));

    await service.create(baseDto() as any);

    expect(prismaMock.dispatch_routes.create).toHaveBeenCalledTimes(1);
  });

  it('QUI-1130: a note on an active (pending) stop of another planilla still blocks', async () => {
    prismaMock.dispatch_notes.findMany.mockResolvedValue(buildExistingNotes());
    prismaMock.dispatch_route_stops.findMany.mockResolvedValue([
      { dispatch_note_id: 900, status: 'rejected', route: { status: 'closed' } },
      { dispatch_note_id: 900, status: 'pending', route: { status: 'draft' } },
    ]);

    await expect(service.create(baseDto() as any)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(prismaMock.dispatch_routes.create).not.toHaveBeenCalled();
  });

  it('throws BadRequestException when a dispatch_note does not exist / belong to the store', async () => {
    // Only one of the two requested notes comes back.
    prismaMock.dispatch_notes.findMany.mockResolvedValue([
      buildExistingNotes()[0],
    ]);

    await expect(service.create(baseDto() as any)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(prismaMock.dispatch_routes.create).not.toHaveBeenCalled();
  });

  it('throws BadRequestException when an internal route has no driver_user_id', async () => {
    await expect(
      service.create(
        baseDto({ driver_user_id: undefined }) as any,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prismaMock.dispatch_routes.create).not.toHaveBeenCalled();
  });

  it('throws BadRequestException on duplicated dispatch_note_id in stops', async () => {
    await expect(
      service.create(
        baseDto({
          stops: [
            { dispatch_note_id: 900, stop_sequence: 1 },
            { dispatch_note_id: 900, stop_sequence: 2 },
          ],
        }) as any,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prismaMock.dispatch_routes.create).not.toHaveBeenCalled();
  });

  it('throws DSP_NOTE_NOT_ELIGIBLE_001 when a note is not planificable (delivered) on create', async () => {
    const notes = buildExistingNotes();
    notes[0].status = 'delivered';
    prismaMock.dispatch_notes.findMany.mockResolvedValue(notes);
    prismaMock.dispatch_route_stops.findMany.mockResolvedValue([]);

    await expect(service.create(baseDto() as any)).rejects.toMatchObject({
      errorCode: 'DSP_NOTE_NOT_ELIGIBLE_001',
    });
    // Rejected before persisting anything.
    expect(prismaMock.dispatch_routes.create).not.toHaveBeenCalled();
    expect(prismaMock.dispatch_notes.update).not.toHaveBeenCalled();
  });

  it('auto-confirms a draft dispatch_note and emits dispatch_note.confirmed on create', async () => {
    const notes = buildExistingNotes();
    notes[0].status = 'draft'; // 900 in draft → must be confirmed on the fly
    notes[1].status = 'confirmed'; // 901 already confirmed → skipped
    prismaMock.dispatch_notes.findMany.mockResolvedValue(notes);
    prismaMock.dispatch_route_stops.findMany.mockResolvedValue([]);
    prismaMock.dispatch_routes.create.mockImplementation((args: any) => ({
      id: 1,
      ...args.data,
    }));

    await service.create(baseDto() as any);

    // The draft note (900) is flipped to 'confirmed' inside the tx.
    expect(prismaMock.dispatch_notes.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 900 },
        data: expect.objectContaining({ status: 'confirmed' }),
      }),
    );
    // Only the draft note produces an update (901 was already confirmed).
    expect(prismaMock.dispatch_notes.update).toHaveBeenCalledTimes(1);
    // A single dispatch_note.confirmed event is emitted post-commit.
    expect(eventEmitterMock.emit).toHaveBeenCalledWith(
      'dispatch_note.confirmed',
      expect.objectContaining({ dispatch_note_id: 900, order_id: 7000 }),
    );
    expect(eventEmitterMock.emit).toHaveBeenCalledTimes(1);
  });

  it('QUI-1486: saca las órdenes del pool y avisa al seguimiento del cliente', async () => {
    prismaMock.dispatch_notes.findMany.mockResolvedValue(buildExistingNotes());
    prismaMock.dispatch_route_stops.findMany.mockResolvedValue([]);
    prismaMock.dispatch_routes.create.mockImplementation((args: any) => ({ id: 1, ...args.data }));

    await service.create(baseDto() as any);

    expect(prismaMock.orders.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [7000, 7001] }, store_id: STORE_ID },
      data: { dispatch_pool_at: null, claimed_by_carrier_user_id: null },
    });
    for (const order_id of [7000, 7001]) {
      expect(serviceEmitterMock.emit).toHaveBeenCalledWith('order.dispatch_updated', {
        store_id: STORE_ID,
        order_id,
      });
    }
  });
});

describe('DispatchRoutesService — addStops (eligibility + auto-confirm)', () => {
  let service: DispatchRoutesService;
  let prismaMock: any;
  let eventEmitterMock: any;
  let orderFlowServiceMock: any;
  let routeFlow: RouteFlowService;

  const STORE_ID = 100;
  const USER_ID = 1;

  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      store_id: STORE_ID,
      organization_id: 1,
      user_id: USER_ID,
      is_super_admin: false,
    } as any);

    prismaMock = {
      dispatch_routes: { findFirst: jest.fn(), update: jest.fn() },
      dispatch_notes: { findMany: jest.fn(), update: jest.fn() },
      dispatch_route_stops: { findMany: jest.fn(), createMany: jest.fn() },
      // `addStops` saca del pool las órdenes que quedan asignadas a la ruta
      // (dispatch_pool_at / claimed_by_carrier_user_id a NULL). Sin esta entrada
      // el mock reventaba con "Cannot read properties of undefined".
      orders: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    };
    prismaMock.$transaction = jest.fn((cb: any) => cb(prismaMock));

    eventEmitterMock = { emit: jest.fn() };
    orderFlowServiceMock = { reconcileOrderFromDispatch: jest.fn().mockResolvedValue(undefined) };
    routeFlow = new RouteFlowService(
      prismaMock as any,
      eventEmitterMock as any,
      {} as any,
      {} as any,
      // QUI-498 sumó `orderFlowService` al constructor y el spec dejó de
      // compilar: el mock ya estaba declarado arriba, sólo faltaba pasarlo.
      // La suite entera no corría desde entonces, sin que nadie lo notara.
      orderFlowServiceMock as any,
      dispatchNoteFlowMock as any,
      {} as any,
    );

    service = new DispatchRoutesService(
      prismaMock as any,
      { generateNextNumber: jest.fn() } as any,
      {} as any,
      routeFlow,
      eventEmitterMock as any,
    );
  });

  afterEach(() => jest.clearAllMocks());

  it('throws DSP_NOTE_NOT_ELIGIBLE_001 when adding a delivered note', async () => {
    prismaMock.dispatch_routes.findFirst.mockResolvedValue({
      id: 1,
      status: 'draft',
      stops: [],
    });
    prismaMock.dispatch_notes.findMany.mockResolvedValue([
      {
        id: 902,
        store_id: STORE_ID,
        dispatch_number: 'REM-902',
        status: 'delivered',
        sales_order_id: null,
        order_id: null,
        grand_total: 100,
        needs_collection: undefined,
        invoice: null,
      },
    ]);

    await expect(
      service.addStops(1, { stops: [{ dispatch_note_id: 902 }] } as any),
    ).rejects.toMatchObject({ errorCode: 'DSP_NOTE_NOT_ELIGIBLE_001' });
    // Rejected before inserting the stop or confirming anything.
    expect(prismaMock.dispatch_route_stops.createMany).not.toHaveBeenCalled();
    expect(prismaMock.dispatch_notes.update).not.toHaveBeenCalled();
  });

  it('auto-confirms a draft note added to a dispatched route and emits dispatch_note.confirmed', async () => {
    prismaMock.dispatch_routes.findFirst.mockResolvedValue({
      id: 1,
      status: 'dispatched',
      stops: [],
    });
    // First findMany → new_notes; second findMany → existing_notes_full (empty).
    prismaMock.dispatch_notes.findMany
      .mockResolvedValueOnce([
        {
          id: 903,
          store_id: STORE_ID,
          dispatch_number: 'REM-903',
          status: 'draft',
          sales_order_id: 6000,
          order_id: 8000,
          grand_total: 300,
          needs_collection: undefined,
          invoice: null,
        },
      ])
      .mockResolvedValueOnce([]);
    prismaMock.dispatch_route_stops.findMany.mockResolvedValue([]); // other_stops
    prismaMock.dispatch_route_stops.createMany.mockResolvedValue({ count: 1 });
    prismaMock.dispatch_routes.update.mockImplementation((args: any) => ({
      id: 1,
      ...args.data,
    }));

    await service.addStops(1, { stops: [{ dispatch_note_id: 903 }] } as any);

    // The newly added draft note is confirmed inside the tx.
    expect(prismaMock.dispatch_notes.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 903 },
        data: expect.objectContaining({ status: 'confirmed' }),
      }),
    );
    // QUI-1486: el seguimiento del cliente se entera de que hay quien lo lleve.
    expect(eventEmitterMock.emit).toHaveBeenCalledWith('order.dispatch_updated', {
      store_id: STORE_ID,
      order_id: 8000,
    });
    // And the confirmed event is emitted post-commit with the full payload.
    expect(eventEmitterMock.emit).toHaveBeenCalledWith(
      'dispatch_note.confirmed',
      expect.objectContaining({
        dispatch_note_id: 903,
        dispatch_number: 'REM-903',
        store_id: STORE_ID,
        sales_order_id: 6000,
        order_id: 8000,
      }),
    );
  });

  describe('la orden de lo agregado', () => {
    const add = async (status: string) => {
      prismaMock.dispatch_routes.findFirst.mockResolvedValue({ id: 1, status, stops: [] });
      const note = (id: number, order_id: number) => ({
        id, store_id: STORE_ID, dispatch_number: `REM-${id}`, status: 'draft',
        sales_order_id: null, order_id, grand_total: 300, invoice: null,
      });
      prismaMock.dispatch_notes.findMany
        .mockResolvedValueOnce([note(903, 8000), note(904, 8000), note(905, 8001)])
        .mockResolvedValueOnce([]);
      prismaMock.dispatch_route_stops.findMany.mockResolvedValue([]);
      prismaMock.dispatch_route_stops.createMany.mockResolvedValue({ count: 3 });
      prismaMock.dispatch_routes.update.mockImplementation((args: any) => ({ id: 1, ...args.data }));
      return service.addStops(1, {
        stops: [903, 904, 905].map((dispatch_note_id) => ({ dispatch_note_id })),
      } as any);
    };

    it('en una ruta que ya salió se pone al día, una vez por orden', async () => {
      await add('dispatched');
      expect(orderFlowServiceMock.reconcileOrderFromDispatch.mock.calls).toEqual([
        [8000, STORE_ID],
        [8001, STORE_ID],
      ]);
    });

    it('en una ruta en borrador espera a que salga', async () => {
      await add('draft');
      expect(orderFlowServiceMock.reconcileOrderFromDispatch).not.toHaveBeenCalled();
    });

    it('si ponerla al día falla, las paradas quedan agregadas y no se pide repetir', async () => {
      orderFlowServiceMock.reconcileOrderFromDispatch.mockRejectedValue(new Error('base ocupada'));
      await expect(add('dispatched')).resolves.toMatchObject({ id: 1 });
    });
  });

  // QUI-660 r3 (P2-2): la tienda agrega paradas a una planilla asignada.
  describe('aviso «planilla actualizada» (stops_added)', () => {
    const arrange = (routeRow: Record<string, unknown>) => {
      prismaMock.dispatch_routes.findFirst.mockResolvedValue({
        status: 'draft',
        stops: [],
        ...routeRow,
      });
      prismaMock.dispatch_notes.findMany
        .mockResolvedValueOnce([
          {
            id: 904,
            store_id: STORE_ID,
            dispatch_number: 'REM-904',
            status: 'confirmed',
            sales_order_id: null,
            order_id: null,
            grand_total: 100,
            needs_collection: undefined,
            invoice: null,
          },
        ])
        .mockResolvedValueOnce([]);
      prismaMock.dispatch_route_stops.findMany.mockResolvedValue([]);
      prismaMock.dispatch_route_stops.createMany.mockResolvedValue({ count: 1 });
      prismaMock.dispatch_routes.update.mockImplementation((args: any) => ({
        ...routeRow,
        ...args.data,
      }));
      const routesEmitter = { emit: jest.fn() };
      const svc = new DispatchRoutesService(
        prismaMock as unknown as StorePrismaService,
        { generateNextNumber: jest.fn() } as unknown as RouteNumberGenerator,
        {} as unknown as GeocodingService,
        routeFlow,
        routesEmitter as unknown as EventEmitter2,
      );
      return { svc, routesEmitter };
    };

    it('planilla del panel asignada → avisa al conductor', async () => {
      const { svc, routesEmitter } = arrange({
        id: 1,
        route_number: 'PLN-1',
        is_carrier_route: false,
        is_primary_driver_external: false,
        driver_user_id: 7,
      });
      await svc.addStops(1, { stops: [{ dispatch_note_id: 904 }] } as any);
      expect(routesEmitter.emit).toHaveBeenCalledWith(
        'dispatch_route.carrier_route_updated',
        {
          store_id: STORE_ID,
          route_id: 1,
          route_number: 'PLN-1',
          driver_user_id: 7,
          change: 'stops_added',
        },
      );
    });

    it('ruta del pool del repartidor → sin aviso', async () => {
      const { svc, routesEmitter } = arrange({
        id: 1,
        route_number: 'PLN-1',
        is_carrier_route: true,
        is_primary_driver_external: false,
        driver_user_id: 7,
      });
      await svc.addStops(1, { stops: [{ dispatch_note_id: 904 }] } as any);
      expect(routesEmitter.emit).not.toHaveBeenCalled();
    });
  });
});

describe('DispatchRoutesService — rutas pendientes de cierre (QUI-1124)', () => {
  const STORE_ID = 100;
  // 2026-12-06 10:00 en Bogotá; el día empieza a las 05:00 UTC.
  const NOW = new Date('2026-12-06T15:00:00.000Z');
  const TODAY_START = new Date('2026-12-06T05:00:00.000Z');
  let prismaMock: any;
  let service: DispatchRoutesService;

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(NOW);
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      store_id: STORE_ID,
      organization_id: 1,
      user_id: 1,
      is_super_admin: false,
    } as any);
    prismaMock = {
      store_settings: {
        findFirst: jest.fn().mockResolvedValue({
          settings: {},
          stores: { timezone: 'America/Bogota' },
        }),
      },
      dispatch_routes: {
        count: jest.fn().mockResolvedValue(0),
        aggregate: jest.fn().mockResolvedValue({ _sum: {} }),
        findMany: jest.fn().mockResolvedValue([]),
      },
    };
    service = new DispatchRoutesService(
      prismaMock as any,
      {} as any,
      {} as any,
      {} as any,
      { emit: jest.fn() } as any,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const pendingWhere = {
    store_id: STORE_ID,
    status: { in: ['draft', 'dispatched', 'in_transit'] },
    planned_date: { lt: TODAY_START },
  };

  it('stats cuenta las abiertas con fecha planeada anterior a hoy en la zona de la tienda', async () => {
    prismaMock.dispatch_routes.count.mockImplementation(async ({ where }: any) =>
      where.planned_date ? 3 : 1,
    );
    const stats = await service.getStats();
    expect(prismaMock.dispatch_routes.count).toHaveBeenCalledWith({ where: pendingWhere });
    expect(stats.pending_close).toBe(3);
    expect(stats.draft).toBe(1);
  });

  it('el listado con pending_close filtra solo esas rutas sin pisar los demás filtros', async () => {
    await service.findAll({ page: 1, limit: 10, pending_close: true, status: 'in_transit' } as any);
    const where = prismaMock.dispatch_routes.findMany.mock.calls[0][0].where;
    expect(where.status).toBe('in_transit');
    expect(where.AND).toEqual([pendingWhere]);
  });

  it('el listado sin pending_close conserva el comportamiento de hoy', async () => {
    await service.findAll({ page: 1, limit: 10 } as any);
    const where = prismaMock.dispatch_routes.findMany.mock.calls[0][0].where;
    expect(where).toEqual({ store_id: STORE_ID });
    expect(prismaMock.store_settings.findFirst).not.toHaveBeenCalled();
  });
});
