import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { EMPTY, Observable, of, Subject } from 'rxjs';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { DialogService, ToastService } from '../../../../../../../shared/components/index';
import { KdsStatusConfirmModalComponent } from '../../components/kds-status-confirm-modal/kds-status-confirm-modal.component';
import { KdsTicketCardComponent } from '../../components/kds-ticket-card/kds-ticket-card.component';
import { KdsTicketDetailModalComponent } from '../../components/kds-ticket-detail-modal/kds-ticket-detail-modal.component';
import { KdsTicketListComponent } from '../../components/kds-ticket-list/kds-ticket-list.component';
import type { KitchenTicket, KitchenTicketItem } from '../../interfaces';
import {
  KdsSseService,
  KdsStationsService,
  KdsVoiceService,
  KitchenTicketsService,
} from '../../services';
import { KitchenTicketPrintService } from '../../services/kitchen-ticket-print.service';
import { RecipesService } from '../../../recipes/services/recipes.service';
import { KdsBoardPageComponent } from './kds-board-page.component';

/**
 * QUI-1504 — toques repetidos en el MISMO punto de la pantalla, con tablero, tarjeta,
 * detalle y ventana reales: cada toque lo recibe lo que haya quedado bajo el dedo.
 */
describe('KdsBoardPageComponent · toques repetidos con la confirmación encendida', () => {
  const REPEATS = [100, 1_000, 2_000, 4_000];
  const FIRED = Date.now() - 60_000;
  const tickets = signal<KitchenTicket[]>([]);
  const confirmStatusChange = signal(true);
  let calls: string[];

  type Status = 'pending' | 'in_preparation' | 'ready';
  const ticket = (id: number, status: Status | 'delivered'): KitchenTicket => ({
    id,
    store_id: 10,
    order_id: id + 100,
    status,
    fired_at: new Date(FIRED + id * 1_000).toISOString(),
    order: { order_number: `A-${id}`, delivery_type: 'direct_delivery' },
    items: [
      {
        id: id * 10,
        kitchen_ticket_id: id,
        order_item_id: id * 10,
        product_id: 300,
        quantity: 1,
        status,
        product: {
          id: 300,
          name: 'Ajiaco',
          recipes: [{ id: 1, is_active: true, product_variant_id: null }],
        },
      } as KitchenTicketItem,
    ],
  });

  /** Responde al instante: el siguiente paso aparece ya bajo el dedo. */
  const answer = (name: string, status: Status | 'delivered') => (id: number) => {
    calls.push(`${name} ${id}`);
    return of(ticket(id, status));
  };

  beforeEach(() => {
    calls = [];
    confirmStatusChange.set(true);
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
            deliverableTypes: signal(null),
            snapshotVersion: signal(1),
            connectionState: signal('open'),
            lastReconnect: signal(null),
            lastError: signal(null),
            autoDelivered: signal(new Set<number>()),
            mode: signal('live'),
            consecutiveFailures: signal(0),
            hasSnapshot: signal(true),
            reconcileConfirmedTicket: (next: KitchenTicket) =>
              tickets.update((list) => list.map((t) => (t.id === next.id ? next : t))),
            refreshSnapshot: () => Promise.resolve(),
            connect: () => undefined,
            disconnect: () => undefined,
            reset: () => undefined,
          },
        },
        {
          provide: KdsStationsService,
          useValue: {
            selectedStationId: signal(1),
            openSession: signal(null),
            sessionOpenedByMe: signal(false),
            sessionHeldByOther: signal(false),
            canForceTakeCurrentStation: signal(false),
            canManageTickets: signal(true),
            needsStationChoice: () => false,
            activeStations: () => [],
            selectedStation: () => null,
            loadStations: () => of([]),
            refreshOpenSession: () => of(null),
          },
        },
        {
          provide: KdsVoiceService,
          useValue: {
            available: signal(false),
            enter: () => undefined,
            observe: () => undefined,
            leave: () => undefined,
          },
        },
        {
          provide: KitchenTicketsService,
          useValue: {
            start: answer('iniciar', 'in_preparation'),
            markReady: answer('listo', 'ready'),
            markDelivered: answer('entregar', 'delivered'),
            setItemReady: (itemId: number) => answer('listo', 'ready')(itemId / 10),
            getTicketVerification: (): Observable<never> => EMPTY,
          },
        },
        {
          provide: ToastService,
          useValue: { success: () => undefined, error: () => undefined, warning: () => undefined },
        },
        { provide: DialogService, useValue: {} },
        {
          provide: RecipesService,
          useValue: { recipeChanged$: new Subject(), getByProduct: () => EMPTY },
        },
        { provide: StoreSettingsFacade, useValue: { settings: signal(null) } },
        {
          provide: KitchenTicketPrintService,
          useValue: { canPrintTickets: () => false, printOnPreparation: () => undefined },
        },
        {
          provide: AuthFacade,
          useValue: { hasPermission: () => true, userPermissions: signal([]), userRoles: signal([]) },
        },
      ],
    });
    TestBed.overrideComponent(KdsBoardPageComponent, {
      set: {
        imports: [
          KdsTicketListComponent,
          KdsTicketCardComponent,
          KdsTicketDetailModalComponent,
          KdsStatusConfirmModalComponent,
        ],
        schemas: [NO_ERRORS_SCHEMA],
      },
    });
  });

  async function render(status: Status) {
    tickets.set([ticket(1, status), ticket(2, status), ticket(3, status)]);
    const fixture = TestBed.createComponent(KdsBoardPageComponent);
    fixture.autoDetectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const settle = async () => {
      for (let i = 0; i < 6; i++) await new Promise((r) => requestAnimationFrame(() => r(null)));
    };
    await settle();
    const card = () => root.querySelector<HTMLElement>('[data-ticket-id="1"]')!;
    // Lo que otras pruebas dejen en la página puede sacar la tarjeta de la ventana,
    // y fuera de ella `elementFromPoint` no encuentra nada.
    card().scrollIntoView({ block: 'center', behavior: 'instant' });
    const button = (scope: HTMLElement, text: string) =>
      [...scope.querySelectorAll('button')].find((b) => b.textContent!.trim() === text)!;
    const centre = (element: HTMLElement) => {
      element.scrollIntoView({ block: 'nearest' });
      const { left, top, width, height } = element.getBoundingClientRect();
      return { x: left + width / 2, y: top + height / 2 };
    };
    /** Toca un punto de la pantalla, no un botón: lo recibe lo que esté ahí. */
    const tap = async ({ x, y }: { x: number; y: number }, at: number) => {
      const event = new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y });
      Object.defineProperty(event, 'timeStamp', { value: at });
      document.elementFromPoint(x, y)?.dispatchEvent(event);
      await settle();
    };
    const go = () => root.querySelector<HTMLElement>('[data-testid="kds-confirm-go"]')!;
    /** Corre la ventana para que su botón de confirmar quede justo en ese punto. */
    const putGoAt = async ({ x, y }: { x: number; y: number }) => {
      const { left, top, width, height } = go().getBoundingClientRect();
      const wrapper = root.querySelector<HTMLElement>(
        'app-kds-status-confirm-modal [data-vendix-modal-wrapper]',
      )!;
      wrapper.style.translate = `${x - left - width / 2}px ${y - top - height / 2}px`;
      await settle();
      expect(document.elementFromPoint(x, y)?.closest('[data-testid="kds-confirm-go"]')).toBe(go());
    };
    /** Centro del botón de la tarjeta #1, sin desplazar nada. */
    const cardPoint = (text: string) => {
      const { left, top, width, height } = button(card(), text).getBoundingClientRect();
      return { x: left + width / 2, y: top + height / 2 };
    };
    return {
      page: fixture.componentInstance,
      putGoAt,
      cardPoint,
      card,
      button,
      centre,
      tap,
      detail: () => root.querySelector<HTMLElement>('app-kds-ticket-detail-modal')!,
      confirmWindow: () => root.querySelector<HTMLElement>('app-kds-status-confirm-modal')!,
      all: () => root.querySelector<HTMLElement>('[data-testid="kds-confirm-all"]')!,
      settle,
    };
  }
  type Board = Awaited<ReturnType<typeof render>>;

  const steps = [
    { label: 'Iniciar', status: 'pending', sent: 'iniciar 1' },
    { label: 'Listo', status: 'in_preparation', sent: 'listo 1' },
    { label: 'Entregar', status: 'ready', sent: 'entregar 1' },
  ] as const;

  for (const origin of ['la tarjeta', 'el detalle'] as const) {
    const openFrom = async (board: Board) => {
      if (origin === 'la tarjeta') return board.card();
      board.page.openDetail(tickets()[0]);
      await board.settle();
      return board.detail();
    };

    for (const { label, status, sent } of steps) {
      it(`«${label}» desde ${origin}: tras confirmar, insistir en el mismo punto no cambia nada más`, async () => {
        const board = await render(status);
        await board.tap(board.centre(board.button(await openFrom(board), label)), 1_000);
        expect(calls).toEqual([]);
        if (label === 'Listo') await board.tap(board.centre(board.all()), 2_000);

        // Lo peor: al salir la #1, el botón de la #2 queda justo bajo el dedo.
        const go = board.cardPoint(label);
        await board.putGoAt(go);
        await board.tap(go, 7_000);
        expect(calls).toEqual([sent]);
        expect(board.page.statusConfirm()).toBeNull();
        expect(board.page.detailOpen()).toBeFalse();
        const under = document.elementFromPoint(go.x, go.y);
        expect(under?.closest('button')?.textContent?.trim()).toBe(label);
        expect(under?.closest('[data-ticket-id]')?.getAttribute('data-ticket-id')).toBe('2');
        for (const later of REPEATS) await board.tap(go, 7_000 + later);
        expect(calls).toEqual([sent]);
        expect(board.page.statusConfirm()).toBeNull();
        expect(board.page.detailOpen()).toBeFalse();
      });
    }

    it(`insistir en «Entregar» desde ${origin} nunca entrega, aunque la ventana quede bajo el dedo`, async () => {
      const board = await render('ready');
      const point = board.centre(board.button(await openFrom(board), 'Entregar'));
      await board.tap(point, 1_000);
      expect(board.page.statusConfirm()?.action).toBe('deliver');
      await board.putGoAt(point);

      for (const later of REPEATS) await board.tap(point, 1_000 + later);
      expect(calls).toEqual([]);
      expect(board.confirmWindow().textContent).toContain('toca otra parte del botón');
      // Un toque a conciencia, en otra parte del botón, sí entrega.
      await board.tap({ x: point.x + 40, y: point.y }, 5_500);
      expect(calls).toEqual(['entregar 1']);
    });

    it(`insistir en «Listo» desde ${origin} no entrega`, async () => {
      const board = await render('in_preparation');
      const point = board.centre(board.button(await openFrom(board), 'Listo'));
      await board.tap(point, 1_000);
      for (const later of REPEATS) await board.tap(point, 1_000 + later);
      expect(calls.some((call) => call.startsWith('entregar'))).toBeFalse();
      expect(calls.some((call) => !call.endsWith(' 1'))).toBeFalse();
    });
  }

  it('tocar otro lugar termina la espera: el mismo punto vuelve a responder', async () => {
    const board = await render('pending');
    const point = board.centre(board.button(board.card(), 'Iniciar'));
    await board.tap(point, 1_000);
    await board.putGoAt(point);
    await board.tap(point, 2_000);
    expect(calls).toEqual(['iniciar 1']);
    await board.tap(point, 3_000);
    expect(board.page.statusConfirm()).toBeNull();
    await board.tap({ x: 1, y: 1 }, 3_500);
    await board.tap(point, 4_000);
    expect(board.page.statusConfirm()?.ticket.id).toBe(2);
  });

  it('apagada, un toque cambia directo y pasados 700 ms el mismo punto responde, como siempre', async () => {
    confirmStatusChange.set(false);
    const board = await render('pending');
    const point = board.centre(board.button(board.card(), 'Iniciar'));
    await board.tap(point, 1_000);
    await board.tap(point, 1_100);
    expect(calls).toEqual(['iniciar 1']);
    await board.tap(point, 1_800);
    expect(calls).toEqual(['iniciar 1', 'iniciar 2']);
    expect(board.page.statusConfirm()).toBeNull();
  });
});
