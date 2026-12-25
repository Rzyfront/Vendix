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
import { KdsBoardPageComponent } from './kds-board-page.component';

/** QUI-1327 — marcar platos desde el tablero: bloqueo por plato y confirmación. */
describe('KdsBoardPageComponent · plato por plato', () => {
  const tickets = signal<KitchenTicket[]>([]);
  const selectedStationId = signal<number | null>(1);
  const canManageTickets = signal(true);
  const connectionState = signal<KdsConnectionState>('open');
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
            snapshotVersion: signal(1),
            connectionState,
            lastReconnect: signal(null),
            lastError: signal(null),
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
        { provide: KitchenTicketsService, useValue: { setItemReady, cancel, start, markReady, deliverItem, markDelivered } },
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
      tickets.set([cooking]);
      page.markTicketReady(cooking);
      page.markTicketReady(cooking);
      expect(markReady).toHaveBeenCalledTimes(1);
      expect(drawn(page)).toEqual(['ready', 'ready']);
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

  it('sin turno abierto no envía nada y muestra el aviso', () => {
    canManageTickets.set(false);
    const a = dish(1, 'in_preparation');
    const page = board(ticket('in_preparation', [a]));
    page.toggleTicketItem(a);
    expect(setItemReady).not.toHaveBeenCalled();
    expect(page.sessionGateOpen()).toBeTrue();
  });
});
