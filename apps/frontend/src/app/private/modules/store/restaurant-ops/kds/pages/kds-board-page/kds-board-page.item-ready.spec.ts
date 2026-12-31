import {
  NO_ERRORS_SCHEMA,
  provideZonelessChangeDetection,
  signal,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  ActivatedRoute,
  convertToParamMap,
  provideRouter,
} from '@angular/router';
import { of, Subject } from 'rxjs';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { KitchenTicketPrintService } from '../../services/kitchen-ticket-print.service';
import {
  DialogService,
  ToastService,
} from '../../../../../../../shared/components/index';
import { CANCEL_REASON_PRESETS } from '../../../../../../../shared/constants/cancel-reasons.constant';
import { RecipesService } from '../../../recipes/services/recipes.service';
import type { KitchenTicket, KitchenTicketItem } from '../../interfaces';
import {
  KdsSseService,
  KdsStationsService,
  KdsVoiceService,
  KitchenTicketsService,
} from '../../services';
import { KdsDisplayService } from '../../services/kds-display.service';
import type { KdsConnectionState } from '../../services/kds-sse.service';
import { KdsTicketCardComponent } from '../../components/kds-ticket-card/kds-ticket-card.component';
import { KdsTicketListComponent } from '../../components/kds-ticket-list/kds-ticket-list.component';
import { KDS_DELIVERABLE_DEFAULTS, type KdsDeliverableTypes } from '../../utils/kds-deliverable-types';
import { KdsBoardPageComponent } from './kds-board-page.component';

/** QUI-1327 — marcar platos desde el tablero: bloqueo por plato y confirmación. */
describe('KdsBoardPageComponent · plato por plato', () => {
  const tickets = signal<KitchenTicket[]>([]);
  const selectedStationId = signal<number | null>(1);
  const canManageTickets = signal(true);
  const connectionState = signal<KdsConnectionState>('open');
  /** QUI-1457 — apagada salvo en sus propias pruebas: el toque cambia directo. */
  const confirmStatusChange = signal<boolean | null>(false);
  const deliverableTypes = signal<KdsDeliverableTypes | null>(null);
  const voiceStub = {
    available: signal(true),
    enter: () => undefined,
    observe: () => undefined,
    leave: () => undefined,
  };
  let responses: Subject<KitchenTicket>[];
  let setItemReady: jasmine.Spy;
  let confirm: jasmine.Spy;
  let prompt: jasmine.Spy;
  let cancel: jasmine.Spy;
  let reconcile: jasmine.Spy;
  let start: jasmine.Spy;
  let markReady: jasmine.Spy;
  let toastError: jasmine.Spy;
  let toastWarning: jasmine.Spy;
  let deliverItem: jasmine.Spy;
  let markDelivered: jasmine.Spy;
  let revert: jasmine.Spy;
  let lookup: jasmine.Spy;

  const dish = (id: number, status: KitchenTicketItem['status']): KitchenTicketItem => ({
    id,
    kitchen_ticket_id: 1,
    order_item_id: id + 10,
    product_id: 300 + id,
    quantity: 1,
    status,
  });
  const ticket = (status: KitchenTicket['status'], items: KitchenTicketItem[]): KitchenTicket => ({
    id: 1,
    store_id: 10,
    order_id: 2,
    status,
    fired_at: new Date().toISOString(),
    items,
  });

  beforeEach(() => {
    responses = [];
    canManageTickets.set(true);
    confirmStatusChange.set(false);
    deliverableTypes.set(null);
    connectionState.set('open');
    const respondLater = () => {
      const response = new Subject<KitchenTicket>();
      responses.push(response);
      return response;
    };
    setItemReady = jasmine.createSpy('setItemReady').and.callFake(respondLater);
    start = jasmine.createSpy('start').and.callFake(respondLater);
    markReady = jasmine.createSpy('markReady').and.callFake(respondLater);
    toastError = jasmine.createSpy('error');
    toastWarning = jasmine.createSpy('warning');
    deliverItem = jasmine.createSpy('deliverItem').and.callFake(respondLater);
    markDelivered = jasmine.createSpy('markDelivered').and.callFake(respondLater);
    revert = jasmine.createSpy('revert').and.callFake(respondLater);
    lookup = jasmine.createSpy('getTicketsByIds');
    confirm = jasmine.createSpy('confirm');
    prompt = jasmine.createSpy('prompt');
    cancel = jasmine.createSpy('cancel').and.callFake(() => new Subject<KitchenTicket>());
    reconcile = jasmine.createSpy('reconcileConfirmedTicket');
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { queryParamMap: convertToParamMap({}) } },
        },
        {
          provide: KdsSseService,
          useValue: {
            tickets,
            closed: signal(new Map()),
            confirmStatusChange,
            deliverableTypes,
            snapshotVersion: signal(1),
            connectionState,
            lastReconnect: signal(null),
            lastError: signal(null),
            autoDelivered: signal(new Set<number>()),
            mode: signal('live'),
            consecutiveFailures: signal(0),
            hasSnapshot: signal(true),
            reconcileConfirmedTicket: reconcile,
            refreshSnapshot: () => Promise.resolve(),
            connect: () => undefined,
            disconnect: () => undefined,
            reset: () => undefined,
          },
        },
        {
          provide: KdsStationsService,
          useValue: {
            selectedStationId,
            openSession: signal(null),
            sessionOpenedByMe: signal(false),
            sessionHeldByOther: signal(false),
            canForceTakeCurrentStation: signal(false),
            canManageTickets,
            needsStationChoice: () => false,
            activeStations: () => [],
            selectedStation: () => null,
            loadStations: () => of([]),
            refreshOpenSession: () => of(null),
            heartbeat: () => of(null),
            clearStation: () => undefined,
          },
        },
        { provide: KdsVoiceService, useValue: voiceStub },
        { provide: KitchenTicketsService, useValue: { setItemReady, cancel, start, markReady, deliverItem, markDelivered, revert, getTicketsByIds: lookup } },
        {
          provide: ToastService,
          useValue: { success: () => undefined, error: toastError, warning: toastWarning },
        },
        { provide: DialogService, useValue: { confirm, prompt } },
        { provide: RecipesService, useValue: {} },
        { provide: StoreSettingsFacade, useValue: { settings: signal(null) } },
        {
          provide: KitchenTicketPrintService,
          useValue: { canPrintTickets: () => false, printOnPreparation: () => {}, printTickets: () => {} },
        },
        { provide: AuthFacade, useValue: { hasPermission: () => false } },
        KdsDisplayService,
      ],
    });
    TestBed.overrideComponent(KdsBoardPageComponent, {
      set: { imports: [], schemas: [NO_ERRORS_SCHEMA] },
    });
  });

  function board(current: KitchenTicket) {
    tickets.set([current]);
    return TestBed.createComponent(KdsBoardPageComponent).componentInstance;
  }

  it('dos platos seguidos se envían los dos; cada uno se libera con su respuesta', () => {
    const [a, b] = [dish(1, 'in_preparation'), dish(2, 'in_preparation')];
    // Con un tercero por hacer: el último plato sí bloquea el ticket (prueba aparte).
    const current = ticket('in_preparation', [a, b, dish(3, 'in_preparation')]);
    const page = board(current);

    page.toggleTicketItem(a);
    page.toggleTicketItem(a); // doble toque: una sola petición
    page.toggleTicketItem(b);
    expect(setItemReady.calls.allArgs()).toEqual([[1, true], [2, true]]);
    expect(page.isMutating(1)).toBeFalse();

    responses[0].next(current);
    responses[0].complete();
    expect(reconcile).toHaveBeenCalledOnceWith(current);
    expect([...page.mutatingItemIds()]).toEqual([2]);
    responses[1].error('falló');
    expect(page.mutatingItemIds().size).toBe(0);
  });

  it('el primer plato de un ticket pendiente bloquea el ticket: también lo inicia', () => {
    const a = dish(1, 'pending');
    const page = board(ticket('pending', [a, dish(2, 'pending')]));
    page.toggleTicketItem(a);
    expect(setItemReady).toHaveBeenCalledOnceWith(1, true);
    expect(page.isMutating(1)).toBeTrue();
    responses[0].error('falló');
    expect(page.isMutating(1)).toBeFalse();
  });

  it('desmarcar en un ticket listo pide confirmación', async () => {
    const a = dish(1, 'ready');
    const page = board(ticket('ready', [a, dish(2, 'ready')]));
    confirm.and.resolveTo(false);
    page.toggleTicketItem(a);
    await Promise.resolve();
    expect(setItemReady).not.toHaveBeenCalled();

    confirm.and.resolveTo(true);
    page.toggleTicketItem(a);
    await Promise.resolve();
    expect(setItemReady).toHaveBeenCalledOnceWith(1, false);
  });

  it('QUI-1349: cancelar un ticket pendiente pide el motivo y lo envía', async () => {
    const current = ticket('pending', [dish(1, 'pending')]);
    const page = board(current);
    for (const answer of [undefined, ' x ']) {
      prompt.and.resolveTo(answer);
      page.cancelTicket(current);
      await Promise.resolve();
    }
    expect(cancel).not.toHaveBeenCalled();
    expect(prompt.calls.mostRecent().args[0].suggestions).toBe(CANCEL_REASON_PRESETS);

    prompt.and.resolveTo('Agotado ');
    page.cancelTicket(current);
    await Promise.resolve();
    expect(cancel).toHaveBeenCalledOnceWith(1, 'Agotado');
  });

  it('QUI-1349: en preparación no cancela sin motivo, ni con «Otro» a secas', () => {
    const current = ticket('in_preparation', [dish(1, 'in_preparation')]);
    const page = board(current);
    page.cancelTicket(current);
    page.confirmCancelDisposition('waste');
    page.pickCancelReason('Otro');
    page.confirmCancelDisposition('waste');
    expect(cancel).not.toHaveBeenCalled();
    expect(page.cancelDispositionTicket()).toBe(current);

    page.pickCancelReason('Demora');
    page.confirmCancelDisposition('waste');
    expect(cancel).toHaveBeenCalledOnceWith(1, 'Demora', 'waste');
    // El motivo no se queda para el siguiente ticket.
    page.cancelTicket(current);
    expect(page.cancelReason()).toBe('');
  });

  it('QUI-1366: la barra que ocultó «Pendientes» la recupera mientras tenga algo por despachar', () => {
    const beer = { ...dish(1, 'pending'), is_delivery_only: true };
    const page = board(ticket('pending', [beer]));
    spyOn(page.display, 'visibleColumns').and.returnValue(['ready']);
    expect(page.visibleColumns()).toEqual(['pending', 'ready']);
    // Un plato pendiente respeta la columna oculta, como siempre.
    tickets.set([ticket('pending', [dish(1, 'pending')])]);
    expect(page.visibleColumns()).toEqual(['ready']);
  });

  it('R48: en «Listos» primero lo que la barra puede entregar y al final lo que espera al mesero', () => {
    const at = (id: number, minutesAgo: number, deliveryOnly: boolean, servedInPlace: boolean): KitchenTicket => ({
      ...ticket('ready', [{ ...dish(id, 'ready'), kitchen_ticket_id: id, is_delivery_only: deliveryOnly }]),
      id,
      fired_at: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
      order: { served_in_place: servedInPlace } as KitchenTicket['order'],
    });
    const page = board(at(1, 30, true, true));
    tickets.set([at(1, 30, true, true), at(2, 20, false, true), at(3, 10, true, false), at(4, 25, false, true)]);
    expect(page.readyTickets().map((t) => t.id)).toEqual([3, 4, 2, 1]);

    // QUI-1505 — la tienda apaga «Mostrador» y enciende «Mesa»: el orden cambia en vivo.
    deliverableTypes.set({ ...KDS_DELIVERABLE_DEFAULTS, counter: false, table: true });
    expect(page.readyTickets().map((t) => t.id)).toEqual([1, 4, 2, 3]);
  });

  it('QUI-1368: el tablero dice «En vivo» solo mientras está conectado', () => {
    const page = board(ticket('ready', [dish(1, 'ready')]));
    expect(page.modeLabel()).toBe('En vivo');
    connectionState.set('reconnecting');
    expect(page.modeLabel()).toBe('Reconectando…');
    connectionState.set('error');
    expect(page.modeLabel()).toBe('Sin conexión');
  });

  // QUI-1396 — el toque se ve de inmediato y se corrige si el servidor lo rechaza.
  describe('el toque se ve al instante', () => {
    const drawn = (page: KdsBoardPageComponent) =>
      page.boardTickets().map((t) => [t.status, ...(t.items ?? []).map((it) => it.status)])[0];

    it('un plato se ve listo antes de la respuesta y vuelve atrás con un aviso que dice cuál fue', () => {
      const a = { ...dish(1, 'in_preparation'), product: { id: 301, name: 'Ajiaco' } } as KitchenTicketItem;
      const page = board(ticket('in_preparation', [a, dish(2, 'in_preparation')]));

      page.toggleTicketItem(a);
      expect(drawn(page)).toEqual(['in_preparation', 'ready', 'in_preparation']);
      // Lo confirmado no se toca: de ahí lee la voz.
      expect(tickets()[0].items?.[0].status).toBe('in_preparation');

      responses[0].error('Otra pantalla lo cambió');
      expect(drawn(page)).toEqual(['in_preparation', 'in_preparation', 'in_preparation']);
      const [message, title] = toastError.calls.mostRecent().args;
      expect(message).toContain('Otra pantalla lo cambió');
      expect(title).toBe('No se guardó el cambio de «Ajiaco»');
    });

    it('«Iniciar» y «Listo» mueven el ticket ya; el doble toque no lo pide dos veces', () => {
      const pending = { ...ticket('pending', [dish(1, 'pending')]), daily_number: 23 };
      const page = board(pending);
      page.startTicket(pending);
      page.startTicket(pending);
      expect(start).toHaveBeenCalledTimes(1);
      expect(drawn(page)).toEqual(['in_preparation', 'in_preparation']);
      expect(page.isMutating(1)).toBeTrue();

      responses[0].error('falló');
      expect(drawn(page)).toEqual(['pending', 'pending']);
      expect(page.isMutating(1)).toBeFalse();
      expect(toastError.calls.mostRecent().args[1]).toBe('No se guardó el cambio del ticket #23');

      const cooking = ticket('in_preparation', [dish(1, 'in_preparation')]);
      const later = board(cooking);
      later.markTicketReady(cooking);
      later.markTicketReady(cooking);
      expect(markReady).toHaveBeenCalledTimes(1);
      expect(drawn(later)).toEqual(['ready', 'ready']);
    });

    it('al confirmar queda lo que diga el servidor, no el toque', () => {
      const a = dish(1, 'in_preparation');
      const page = board(ticket('in_preparation', [a, dish(2, 'in_preparation')]));
      page.toggleTicketItem(a);
      const confirmed = ticket('in_preparation', [dish(1, 'ready'), dish(2, 'cancelled')]);
      reconcile.and.callFake((next: KitchenTicket) => tickets.set([next]));
      responses[0].next(confirmed);
      responses[0].complete();
      expect(page.boardTickets()[0]).toBe(confirmed);
      expect(toastError).not.toHaveBeenCalled();
    });

    it('el último plato mueve el ticket y lo bloquea hasta que el servidor confirme', () => {
      const b = dish(2, 'in_preparation');
      const page = board(ticket('in_preparation', [dish(1, 'ready'), b]));
      page.toggleTicketItem(b);
      expect(drawn(page)).toEqual(['ready', 'ready', 'ready']);
      expect(page.isMutating(1)).toBeTrue();
      responses[0].error('falló');
      expect(drawn(page)).toEqual(['in_preparation', 'ready', 'in_preparation']);
      expect(page.isMutating(1)).toBeFalse();
    });
  });

  describe('QUI-1396: doble toque y respuestas que no llegan', () => {
    beforeEach(() => {
      jasmine.clock().install();
      jasmine.clock().mockDate(new Date('2026-12-25T13:00:00Z'));
    });
    afterEach(() => jasmine.clock().uninstall());

    const beer = (status: KitchenTicketItem['status']): KitchenTicketItem => ({
      ...dish(2, status),
      is_delivery_only: true,
    });
    const mixed = (status: KitchenTicketItem['status']) =>
      ticket('in_preparation', [dish(1, 'in_preparation'), beer(status)]);

    it('el doble toque en «Listo» de una bebida nunca la entrega, responda o no el servidor', () => {
      const page = board(mixed('pending'));
      reconcile.and.callFake((next: KitchenTicket) => tickets.set([next]));
      page.toggleTicketItem(beer('pending'));
      const drawnBeer = page.boardTickets()[0].items![1];
      expect(drawnBeer.status).toBe('ready');
      page.deliverTicketItem(drawnBeer);
      // Sin respuesta tampoco la entrega, por mucho que pase.
      jasmine.clock().tick(2_000);
      page.deliverTicketItem(drawnBeer);
      expect(deliverItem).not.toHaveBeenCalled();

      responses[0].next(mixed('ready'));
      responses[0].complete();
      page.deliverTicketItem(beer('ready'));
      expect(deliverItem).toHaveBeenCalledOnceWith(2);
    });

    it('«Entregar» queda bloqueado mientras el «Listo» de esa línea va en camino, aunque llegue antes el aviso en vivo', () => {
      const pending = ticket('pending', [dish(1, 'pending'), beer('pending')]);
      const page = board(pending);
      page.toggleTicketItem(beer('pending'));
      tickets.set([mixed('ready')]);
      TestBed.tick();
      expect(page.isMutating(1)).toBeFalse();
      expect([...page.unconfirmedItemIds()]).toEqual([2]);

      responses[0].next(mixed('ready'));
      responses[0].complete();
      expect(page.unconfirmedItemIds().size).toBe(0);
    });

    it('el doble toque al desmarcar no lo vuelve a marcar; pasado el margen sí', () => {
      const other = dish(2, 'in_preparation');
      const marked = ticket('in_preparation', [dish(1, 'ready'), other]);
      const page = board(marked);
      page.toggleTicketItem(dish(1, 'ready'));
      responses[0].next(ticket('in_preparation', [dish(1, 'in_preparation'), other]));
      responses[0].complete();
      jasmine.clock().tick(300);
      page.toggleTicketItem(dish(1, 'in_preparation'));
      expect(setItemReady).toHaveBeenCalledTimes(1);
      jasmine.clock().tick(400);
      page.toggleTicketItem(dish(1, 'in_preparation'));
      expect(setItemReady.calls.allArgs()).toEqual([[1, false], [1, true]]);
    });

    it('si el servidor responde entre los dos toques, el segundo tampoco entrega', () => {
      const page = board(mixed('pending'));
      page.toggleTicketItem(beer('pending'));
      responses[0].next(mixed('ready'));
      responses[0].complete();
      jasmine.clock().tick(300);
      page.deliverTicketItem(beer('ready'));
      page.markTicketDelivered(mixed('ready'));
      expect(deliverItem).not.toHaveBeenCalled();
      expect(markDelivered).not.toHaveBeenCalled();
      // Otra bebida del mismo ticket sí se puede entregar enseguida.
      page.deliverTicketItem({ ...beer('ready'), id: 9 });
      expect(deliverItem).toHaveBeenCalledOnceWith(9);
    });

    it('«Listo» del ticket y «Entregar» enseguida: solo queda listo', () => {
      const page = board(ticket('in_preparation', [dish(1, 'in_preparation')]));
      page.markTicketReady(tickets()[0]);
      responses[0].next(ticket('ready', [dish(1, 'ready')]));
      responses[0].complete();
      page.markTicketDelivered(ticket('ready', [dish(1, 'ready')]));
      expect(markDelivered).not.toHaveBeenCalled();
      jasmine.clock().tick(700);
      page.markTicketDelivered(ticket('ready', [dish(1, 'ready')]));
      expect(markDelivered).toHaveBeenCalledOnceWith(1);
    });

    it('el doble toque en «Iniciar» no deja listo el ticket aunque el servidor ya respondiera', () => {
      const pending = ticket('pending', [dish(1, 'pending')]);
      const cooking = ticket('in_preparation', [dish(1, 'in_preparation')]);
      const page = board(pending);
      page.startTicket(pending);
      responses[0].next(cooking);
      responses[0].complete();
      jasmine.clock().tick(300);
      page.markTicketReady(cooking);
      expect(markReady).not.toHaveBeenCalled();
      jasmine.clock().tick(400);
      page.markTicketReady(cooking);
      expect(markReady).toHaveBeenCalledOnceWith(1);
    });

    it('el doble toque en un plato no lo desmarca; pasado el margen sí', () => {
      const other = dish(2, 'in_preparation');
      const page = board(ticket('in_preparation', [dish(1, 'in_preparation'), other]));
      page.toggleTicketItem(dish(1, 'in_preparation'));
      responses[0].next(ticket('in_preparation', [dish(1, 'ready'), other]));
      responses[0].complete();
      jasmine.clock().tick(300);
      page.toggleTicketItem(dish(1, 'ready'));
      expect(setItemReady).toHaveBeenCalledTimes(1);
      jasmine.clock().tick(400);
      page.toggleTicketItem(dish(1, 'ready'));
      expect(setItemReady.calls.allArgs()).toEqual([[1, true], [1, false]]);
    });

    it('marcar un plato y tocar «Listo» del ticket enseguida cuentan los dos', () => {
      const current = ticket('in_preparation', [dish(1, 'in_preparation'), dish(2, 'in_preparation')]);
      const page = board(current);
      page.toggleTicketItem(current.items![0]);
      page.markTicketReady(current);
      expect(markReady).toHaveBeenCalledOnceWith(1);
    });

    it('a los 5 segundos sin respuesta vuelve atrás y avisa, en el ticket y en el plato', () => {
      const pending = ticket('pending', [dish(1, 'pending')]);
      const page = board(pending);
      page.startTicket(pending);
      jasmine.clock().tick(5_000);
      expect(page.boardTickets()[0].status).toBe('pending');
      expect(page.isMutating(1)).toBeFalse();
      expect(toastWarning).toHaveBeenCalledOnceWith(
        'Sin confirmar, revisa la conexión.',
        'No hubo respuesta al cambio del ticket #1',
      );

      tickets.set([mixed('pending')]);
      page.toggleTicketItem(dish(1, 'in_preparation'));
      jasmine.clock().tick(5_000);
      expect(page.boardTickets()[0].items![0].status).toBe('in_preparation');
      expect(page.mutatingItemIds().size).toBe(0);
      expect(toastWarning).toHaveBeenCalledTimes(2);
    });

    it('no avisa si respondió a tiempo o si el cambio ya llegó en vivo', () => {
      const page = board(mixed('pending'));
      page.toggleTicketItem(dish(1, 'in_preparation'));
      responses[0].next(mixed('pending'));
      responses[0].complete();
      page.toggleTicketItem(beer('pending'));
      tickets.set([mixed('ready')]);
      jasmine.clock().tick(5_000);
      expect(toastWarning).not.toHaveBeenCalled();
      expect(page.mutatingItemIds().size).toBe(0);
    });
  });

  describe('QUI-1457 / QUI-1504: confirmar cada cambio de estado', () => {
    beforeEach(() => {
      jasmine.clock().install();
      jasmine.clock().mockDate(new Date('2026-12-27T13:00:00Z'));
      // Sin dato del servidor ni ajuste guardado: encendido.
      confirmStatusChange.set(null);
      reconcile.and.callFake((next: KitchenTicket) => tickets.set([next]));
    });
    afterEach(() => jasmine.clock().uninstall());

    const cooking = () =>
      ticket('in_preparation', [1, 2, 3].map((id) => dish(id, 'in_preparation')));

    it('encendida abre la ventana sin cambiar nada; cerrarla tampoco cambia nada', () => {
      const pending = ticket('pending', [dish(1, 'pending')]);
      const page = board(pending);
      page.startTicket(pending);
      expect(page.statusConfirm()).toEqual({ ticket: pending, action: 'start' });
      page.closeStatusConfirm();
      expect(page.statusConfirm()).toBeNull();
      expect(start).not.toHaveBeenCalled();
    });

    it('apagarla en otra pantalla aplica al siguiente toque', () => {
      const page = board(cooking());
      confirmStatusChange.set(false);
      page.markTicketReady(cooking());
      expect(page.statusConfirm()).toBeNull();
      expect(markReady).toHaveBeenCalledOnceWith(1);
    });

    it('tocar un plato suelto lo marca directo', () => {
      const page = board(cooking());
      page.toggleTicketItem(dish(1, 'in_preparation'));
      expect(page.statusConfirm()).toBeNull();
      expect(setItemReady).toHaveBeenCalledOnceWith(1, true);
    });

    /** Lo que avisa el tablero, sin el resto del envío. */
    const notices = (page: KdsBoardPageComponent) =>
      page.unsavedChanges().map(({ state, label, message, canRetry }) => ({ state, label, message, canRetry }));
    const withStatuses = (...statuses: KitchenTicketItem['status'][]) =>
      ticket('in_preparation', statuses.map((status, i) => dish(i + 1, status)));

    it('confirmar cierra ya la ventana y el detalle, y envía un solo cambio', () => {
      const pending = ticket('pending', [dish(1, 'pending')]);
      const page = board(pending);
      page.openDetail(pending);
      page.startTicket(pending);
      page.confirmStatusChange({ kind: 'ticket' });
      page.confirmStatusChange({ kind: 'ticket' });
      expect(start).toHaveBeenCalledOnceWith(1);
      expect(page.statusConfirm()).toBeNull();
      expect(page.detailOpen()).toBeFalse();
      // Se ve en su columna nueva, bloqueado hasta que el servidor responda.
      expect(page.boardTickets()[0].status).toBe('in_preparation');
      expect(page.isMutating(1)).toBeTrue();
      responses[0].next(ticket('in_preparation', [dish(1, 'in_preparation')]));
      responses[0].complete();
      expect(page.isMutating(1)).toBeFalse();
      expect(notices(page)).toEqual([]);
    });

    it('2 de 3 platos: envía esos 2, uno tras otro, y no el ticket', () => {
      const page = board(cooking());
      page.markTicketReady(cooking());
      page.confirmStatusChange({
        kind: 'items',
        changes: [{ itemId: 1, ready: true }, { itemId: 2, ready: true }],
      });
      expect(setItemReady.calls.allArgs()).toEqual([[1, true]]);
      responses[0].next(withStatuses('ready', 'in_preparation', 'in_preparation'));
      responses[0].complete();
      expect(setItemReady.calls.allArgs()).toEqual([[1, true], [2, true]]);
      expect(page.isMutating(1)).toBeTrue();
      responses[1].next(withStatuses('ready', 'ready', 'in_preparation'));
      responses[1].complete();
      expect(page.isMutating(1)).toBeFalse();
      expect(markReady).not.toHaveBeenCalled();
    });

    it('«Entregar» y devolver también se confirman, el ticket y una sola línea', () => {
      const beer = { ...dish(2, 'ready'), is_delivery_only: true };
      const page = board(ticket('in_preparation', [dish(1, 'in_preparation'), beer]));
      page.deliverTicketItem(beer);
      expect(page.statusConfirm()).toEqual(jasmine.objectContaining({ action: 'deliver', itemId: 2 }));
      expect(deliverItem).not.toHaveBeenCalled();
      page.confirmStatusChange({ kind: 'ticket' });
      expect(deliverItem).toHaveBeenCalledOnceWith(2);

      const ready = ticket('ready', [dish(1, 'ready')]);
      const other = board(ready);
      other.markTicketDelivered(ready);
      expect(markDelivered).not.toHaveBeenCalled();
      other.confirmStatusChange({ kind: 'ticket' });
      expect(markDelivered).toHaveBeenCalledOnceWith(1);

      const third = board(ready);
      third.revertTicket(ready);
      expect(confirm).not.toHaveBeenCalled();
      expect(revert).not.toHaveBeenCalled();
      third.confirmStatusChange({ kind: 'ticket' });
      expect(revert).toHaveBeenCalledOnceWith(1);
    });

    it('el último plato abre «Listo» ya marcado; desmarcar en uno listo abre la de devolver', () => {
      const last = withStatuses('ready', 'in_preparation');
      const page = board(last);
      page.toggleTicketItem(last.items![1]);
      expect(setItemReady).not.toHaveBeenCalled();
      expect(page.statusConfirm()).toEqual(
        jasmine.objectContaining({ action: 'ready', marks: [{ itemId: 2, ready: true }] }),
      );

      const ready = ticket('ready', [dish(1, 'ready'), dish(2, 'ready')]);
      const other = board(ready);
      other.toggleTicketItem(ready.items![0]);
      expect(confirm).not.toHaveBeenCalled();
      expect(other.statusConfirm()?.action).toBe('revert');
      other.confirmStatusChange({ kind: 'ticket' });
      expect(setItemReady).toHaveBeenCalledOnceWith(1, false);
    });

    it('si falla, el ticket vuelve a su estado y el aviso dice cuál fue; «Reintentar» lee antes el ticket', () => {
      const page = board(cooking());
      page.markTicketReady(cooking());
      page.confirmStatusChange({ kind: 'ticket' });
      expect(page.boardTickets()[0].status).toBe('ready');
      responses[0].error('Sin internet');
      expect(page.boardTickets()[0].status).toBe('in_preparation');
      expect(page.statusConfirm()).toBeNull();
      expect(notices(page)).toEqual([
        { state: 'failed', label: '«Listo» del ticket #1', message: 'Sin internet', canRetry: true },
      ]);

      lookup.and.returnValue(of([cooking()]));
      page.retryConfirm(page.unsavedChanges()[0]);
      expect(markReady).toHaveBeenCalledTimes(2);
      expect(notices(page)).toEqual([]);
    });

    it('al reintentar no repite un cambio que sí había llegado', () => {
      const page = board(cooking());
      page.revertTicket(cooking());
      page.confirmStatusChange({ kind: 'ticket' });
      jasmine.clock().tick(5_000);
      // Devolver dos veces retrocede dos pasos: sin respuesta no se ofrece repetirlo.
      expect(notices(page)[0]).toEqual(jasmine.objectContaining({ state: 'unconfirmed', canRetry: false }));
      responses[0].error('se cortó');
      expect(notices(page)[0]).toEqual(jasmine.objectContaining({ state: 'failed', canRetry: true }));

      lookup.and.returnValue(of([ticket('pending', [1, 2, 3].map((id) => dish(id, 'pending')))]));
      page.retryConfirm(page.unsavedChanges()[0]);
      expect(revert).toHaveBeenCalledTimes(1);
      expect(notices(page)).toEqual([]);
    });

    it('sin respuesta avisa a los 5 segundos; si llega tarde se aplica y el aviso se quita', () => {
      const page = board(cooking());
      page.markTicketReady(cooking());
      page.confirmStatusChange({ kind: 'ticket' });
      jasmine.clock().tick(5_000);
      expect(notices(page)[0]).toEqual(jasmine.objectContaining({ state: 'unconfirmed', canRetry: true }));
      expect(page.isMutating(1)).toBeFalse();
      const arrived = ticket('ready', [1, 2, 3].map((id) => dish(id, 'ready')));
      responses[0].next(arrived);
      responses[0].complete();
      expect(page.boardTickets()[0]).toBe(arrived);
      expect(notices(page)).toEqual([]);
    });

    it('si falla a mitad reintenta solo los platos que faltan, y al reabrir siguen marcados', () => {
      const page = board(cooking());
      page.markTicketReady(cooking());
      page.confirmStatusChange({
        kind: 'items',
        changes: [{ itemId: 1, ready: true }, { itemId: 2, ready: true }],
      });
      const half = withStatuses('ready', 'in_preparation', 'in_preparation');
      responses[0].next(half);
      responses[0].complete();
      responses[1].error('Sin internet');
      const [unsaved] = page.unsavedChanges();
      expect(unsaved.total).toBe(2);
      expect(unsaved.changes).toEqual([{ itemId: 2, ready: true }]);

      jasmine.clock().tick(1_000);
      page.markTicketReady(half);
      expect(page.statusConfirm()?.marks).toEqual([{ itemId: 2, ready: true }]);
      page.closeStatusConfirm();

      lookup.and.returnValue(of([half]));
      setItemReady.calls.reset();
      page.retryConfirm(unsaved);
      expect(setItemReady).toHaveBeenCalledOnceWith(2, true);
    });

    it('no avisa si el cambio llega en vivo aunque la respuesta se pierda', () => {
      const page = board(cooking());
      page.markTicketReady(cooking());
      page.confirmStatusChange({ kind: 'ticket' });
      tickets.set([ticket('ready', [dish(1, 'ready')])]);
      TestBed.tick();
      expect(page.isMutating(1)).toBeFalse();
      responses[0].error('se cortó');
      expect(notices(page)).toEqual([]);
      expect(toastError).not.toHaveBeenCalled();
    });

    it('si la persona ya salió del tablero, el error se avisa donde esté', () => {
      tickets.set([cooking()]);
      const fixture = TestBed.createComponent(KdsBoardPageComponent);
      fixture.componentInstance.markTicketReady(cooking());
      fixture.componentInstance.confirmStatusChange({ kind: 'ticket' });
      fixture.destroy();
      responses[0].error('Sin internet');
      expect(toastError).toHaveBeenCalledOnceWith('Sin internet', 'No se guardó «Listo» del ticket #1');
    });

    it('sin turno abierto pide el turno en vez de abrir la ventana', () => {
      canManageTickets.set(false);
      const page = board(cooking());
      page.markTicketReady(cooking());
      expect(page.statusConfirm()).toBeNull();
      expect(page.sessionGateOpen()).toBeTrue();
    });
  });

  // Tablero, lista y tarjeta reales: la tarjeta tocada sale y la siguiente sube a su lugar.
  describe('QUI-1396: el doble toque no cae en el ticket del vecino', () => {
    const FIRED = Date.now() - 60_000;
    const neighbour = (id: number, status: 'pending' | 'in_preparation'): KitchenTicket => ({
      ...ticket(status, [
        {
          ...dish(id * 10, status),
          kitchen_ticket_id: id,
          product: { id: 300, name: 'Ajiaco', recipes: [{ id: 1, is_active: true, product_variant_id: null }] },
        } as KitchenTicketItem,
      ]),
      id,
      fired_at: new Date(FIRED + id * 1_000).toISOString(),
    });

    beforeEach(() => {
      TestBed.overrideProvider(AuthFacade, {
        useValue: { hasPermission: () => true, userPermissions: signal([]), userRoles: signal([]) },
      });
      TestBed.overrideComponent(KdsBoardPageComponent, {
        set: { imports: [KdsTicketListComponent, KdsTicketCardComponent], schemas: [NO_ERRORS_SCHEMA] },
      });
    });

    async function render(status: 'pending' | 'in_preparation') {
      tickets.set([neighbour(1, status), neighbour(2, status)]);
      const fixture = TestBed.createComponent(KdsBoardPageComponent);
      fixture.autoDetectChanges();
      const settle = async () => {
        for (let i = 0; i < 6; i++) await new Promise((r) => requestAnimationFrame(() => r(null)));
      };
      await settle();
      const root = fixture.nativeElement as HTMLElement;
      const control = (id: number, text: string) => {
        const card = root.querySelector(`[data-ticket-id="${id}"]`)!;
        const found = [...card.querySelectorAll('button')].find((b) => b.textContent!.includes(text))!;
        found.scrollIntoView({ block: 'nearest' });
        const { left, top, width, height } = found.getBoundingClientRect();
        return { x: left + width / 2, y: top + height / 2 };
      };
      /** Toca un punto de la pantalla, no un botón: lo recibe lo que esté ahí. */
      const tap = async ({ x, y }: { x: number; y: number }, at: number) => {
        const target = document.elementFromPoint(x, y)!;
        const event = new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y });
        Object.defineProperty(event, 'timeStamp', { value: at });
        target.dispatchEvent(event);
        await settle();
        return target.closest('[data-ticket-id]')?.getAttribute('data-ticket-id');
      };
      return { page: fixture.componentInstance, control, tap };
    }

    // Con un solo plato en el ticket ya no hay marca por plato (Rafael, 31-dic:
    // kds-item-ready.spec.ts), así que aquí solo se toca lo que el ticket ofrece.
    const cases = [
      { label: 'Iniciar', status: 'pending', sent: () => start, first: [1], second: [2] },
      { label: 'Listo', status: 'in_preparation', sent: () => markReady, first: [1], second: [2] },
    ] as const;
    for (const { label, status, sent, first, second } of cases) {
      it(`«${label}»: el segundo toque en el mismo punto se ignora; pasado el margen cuenta`, async () => {
        const { page, control, tap } = await render(status);
        const point = control(1, label);
        expect(await tap(point, 1_000)).toBe('1');
        // El dedo cae casi en el mismo punto, y ahí ya está el ticket #2.
        expect(await tap({ x: point.x + 6, y: point.y + 4 }, 1_200)).toBe('2');
        expect(sent().calls.allArgs()).toEqual([[...first]]);
        expect(page.detailOpen()).toBeFalse();

        await tap(point, 1_800);
        expect(sent().calls.allArgs()).toEqual([[...first], [...second]]);
      });
    }

    it('dos tickets distintos, tocados seguidos cada uno en su lugar, cuentan los dos', async () => {
      const { control, tap } = await render('in_preparation');
      // De abajo hacia arriba: el de arriba no se mueve.
      await tap(control(2, 'Listo'), 1_000);
      await tap(control(1, 'Listo'), 1_200);
      expect(markReady.calls.allArgs()).toEqual([[2], [1]]);
    });
  });

  it('sin turno abierto no envía nada y muestra el aviso', () => {
    canManageTickets.set(false);
    const a = dish(1, 'in_preparation');
    const page = board(ticket('in_preparation', [a]));
    page.toggleTicketItem(a);
    expect(setItemReady).not.toHaveBeenCalled();
    expect(page.sessionGateOpen()).toBeTrue();
  });
});
