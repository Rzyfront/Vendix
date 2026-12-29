import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { KitchenTicketPrintService } from '../../services/kitchen-ticket-print.service';
import { DialogService, ToastService } from '../../../../../../../shared/components/index';
import { RecipesService } from '../../../recipes/services/recipes.service';
import type { KdsClosedTicketRef, KitchenTicket, KitchenTicketStatus } from '../../interfaces';
import {
  KdsSseService,
  KdsStationsService,
  KdsVoiceService,
  KitchenTicketsService,
} from '../../services';
import { KdsBoardPageComponent } from './kds-board-page.component';

/** QUI-1329 — columnas, conteo real, «Ver más» y enlace directo. */
describe('KdsBoardPageComponent · cerrados del día', () => {
  const at = (n: number) => new Date(Date.UTC(2026, 11, 22, 13, 0, n)).toISOString();
  const ticket = (id: number, status: KitchenTicketStatus, over: Partial<KitchenTicket> = {}) =>
    ({
      id,
      kds_id: 1,
      status,
      business_date: null,
      fired_at: at(id),
      updated_at: at(id),
      items: [],
      ...over,
    }) as unknown as KitchenTicket;
  const ref = (id: number, over: Partial<KdsClosedTicketRef> = {}): [number, KdsClosedTicketRef] => [
    id,
    {
      id,
      kds_id: 1,
      status: 'delivered',
      updated_at: at(id),
      has_dishes: true,
      has_deliveries: false,
      ...over,
    },
  ];

  const tickets = signal<KitchenTicket[]>([]);
  const closed = signal<ReadonlyMap<number, KdsClosedTicketRef>>(new Map());
  const selectedStationId = signal<number | null>(1);
  let query: Record<string, string>;
  let loadClosed: jasmine.Spy;
  let getTicketsByIds: jasmine.Spy;
  let observe: jasmine.Spy;
  let toastError: jasmine.Spy;

  beforeEach(() => {
    query = {};
    tickets.set([]);
    closed.set(new Map());
    selectedStationId.set(1);
    loadClosed = jasmine.createSpy('loadClosed').and.resolveTo();
    getTicketsByIds = jasmine.createSpy('getTicketsByIds');
    observe = jasmine.createSpy('observe');
    toastError = jasmine.createSpy('error');
  });

  function board() {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { queryParamMap: convertToParamMap(query) } },
        },
        {
          provide: KdsSseService,
          useValue: {
            tickets,
            closed,
            loadClosed,
            collapseClosed: () => undefined,
            snapshotVersion: signal(1),
            confirmStatusChange: signal(null),
            deliverableTypes: signal(null),
            connectionState: signal('open'),
            lastReconnect: signal(null),
            lastError: signal(null),
            autoDelivered: signal(new Set<number>()),
            mode: signal('live'),
            consecutiveFailures: signal(0),
            hasSnapshot: signal(true),
            refreshSnapshot: () => Promise.resolve(),
            connect: () => undefined,
            disconnect: () => undefined,
          },
        },
        {
          provide: KdsStationsService,
          useValue: {
            selectedStationId,
            openSession: signal(null),
            sessionOpenedByMe: signal(null),
            loadStations: () => of([]),
            refreshOpenSession: () => of(null),
          },
        },
        { provide: KdsVoiceService, useValue: { available: signal(true), enter: () => {}, observe, leave: () => {} } },
        { provide: KitchenTicketsService, useValue: { getTicketsByIds } },
        { provide: ToastService, useValue: { error: toastError } },
        { provide: DialogService, useValue: {} },
        { provide: RecipesService, useValue: {} },
        { provide: StoreSettingsFacade, useValue: { settings: signal(null) } },
        {
          provide: KitchenTicketPrintService,
          useValue: { canPrintTickets: () => false, printOnPreparation: () => {}, printTickets: () => {} },
        },
        { provide: AuthFacade, useValue: {} },
      ],
    });
    TestBed.overrideComponent(KdsBoardPageComponent, { set: { template: '', imports: [] } });
    const fixture = TestBed.createComponent(KdsBoardPageComponent);
    fixture.detectChanges();
    return { fixture, page: fixture.componentInstance };
  }

  it('el contador es el total real de la estación, no lo que está en memoria', () => {
    tickets.set([ticket(1, 'pending'), ticket(100, 'delivered'), ticket(99, 'delivered')]);
    closed.set(
      new Map([
        ...Array.from({ length: 50 }, (_, i) => ref(51 + i)),
        ref(200, { kds_id: 2 }),
        ref(201, { status: 'cancelled' }),
        ref(202, { business_date: '2020-01-01' }),
      ]),
    );
    const { page } = board();
    expect(page.columnCounts()).toEqual({
      pending: 1,
      in_preparation: 0,
      ready: 0,
      delivered: 50,
      cancelled: 1,
    });
    expect(page.remainingIn('delivered')).toBe(48);
    expect(page.remainingIn('pending')).toBe(0);
  });

  it('«Ver más» pide los siguientes más recientes y avisa si falla', async () => {
    tickets.set([ticket(100, 'delivered')]);
    closed.set(new Map(Array.from({ length: 50 }, (_, i) => ref(51 + i))));
    const { page } = board();
    await page.showMore('delivered');
    expect(loadClosed).toHaveBeenCalledOnceWith(Array.from({ length: 20 }, (_, i) => 99 - i));

    loadClosed.and.rejectWith(new Error('sin red'));
    await page.showMore('delivered');
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(page.loadingMore()).toBeNull();
  });

  it('activos: el más viejo arriba; cerrados: el más reciente arriba', () => {
    tickets.set([
      ticket(3, 'pending'),
      ticket(1, 'pending'),
      ticket(7, 'delivered'),
      ticket(9, 'delivered'),
    ]);
    const { page } = board();
    expect(page.ticketsForColumn('pending').map((t) => t.id)).toEqual([1, 3]);
    expect(page.ticketsForColumn('delivered').map((t) => t.id)).toEqual([9, 7]);
  });

  it('un evento solo rehace la columna que cambió', () => {
    tickets.set([ticket(1, 'pending'), ticket(2, 'ready')]);
    const { page } = board();
    const [pending, ready] = [page.pendingTickets(), page.readyTickets()];
    tickets.update((list) => [...list, ticket(3, 'ready')]);
    expect(page.pendingTickets()).toBe(pending);
    expect(page.readyTickets()).not.toBe(ready);
  });

  it('la voz recibe todos los activos de la estación, se vean o no', () => {
    tickets.set(Array.from({ length: 120 }, (_, i) => ticket(i + 1, 'pending')));
    board();
    expect(observe.calls.mostRecent().args[0].tickets.length).toBe(120);
  });

  it('un enlace directo a un entregado que no está en memoria lo trae y lo abre', () => {
    query = { ticket: '60' };
    closed.set(new Map([ref(60)]));
    getTicketsByIds.and.returnValue(of([ticket(60, 'delivered')]));
    const { page } = board();
    expect(getTicketsByIds).toHaveBeenCalledOnceWith([60]);
    expect(page.detailTicket()?.id).toBe(60);
  });

  it('el detalle abierto no se cierra si su ticket sale de memoria, y sigue en vivo si vuelve', () => {
    const { page } = board();
    tickets.set([ticket(5, 'ready'), ticket(6, 'ready')]);
    page.openDetail(tickets()[0]);
    tickets.update((list) => list.map((t) => (t.id === 5 ? ticket(5, 'delivered') : t)));
    expect(page.detailTicket()?.status).toBe('delivered');

    tickets.update((list) => list.filter((t) => t.id !== 5));
    expect(page.detailTicket()?.status).toBe('delivered');
    tickets.update((list) => [...list, ticket(5, 'ready')]);
    expect(page.detailTicket()?.status).toBe('ready');

    page.openDetail(ticket(60, 'cancelled')); // de uno a otro que no está en memoria
    expect(page.detailTicket()?.id).toBe(60);
    page.closeDetail();
    expect(page.detailTicket()).toBeNull();
  });
});
