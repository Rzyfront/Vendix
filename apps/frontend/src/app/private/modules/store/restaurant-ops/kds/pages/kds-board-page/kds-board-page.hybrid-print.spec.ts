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
import { of, Subject, throwError } from 'rxjs';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { KitchenTicketPrintService } from '../../services/kitchen-ticket-print.service';
import {
  DialogService,
  ToastService,
} from '../../../../../../../shared/components/index';
import { RecipesService } from '../../../recipes/services/recipes.service';
import type { KitchenTicket, KitchenTicketItem } from '../../interfaces';
import {
  KdsSseService,
  KdsStationsService,
  KdsVoiceService,
  KitchenTicketsService,
} from '../../services';
import { KdsDisplayService } from '../../services/kds-display.service';
import { KdsBoardPageComponent } from './kds-board-page.component';

/**
 * QUI-1301 — cocina híbrida «Al pasar a preparación»: imprime SOLO el KDS cuya
 * acción recibió `print_comanda` del backend, después de aplicar el cambio.
 */
describe('KdsBoardPageComponent · comanda al pasar a preparación (QUI-1301)', () => {
  const tickets = signal<KitchenTicket[]>([]);
  const confirmStatusChange = signal(false);
  let start: jasmine.Spy;
  let setItemReady: jasmine.Spy;
  let reconcile: jasmine.Spy;
  let printOnPreparation: jasmine.Spy;
  let printTickets: jasmine.Spy;

  const dish = (id: number): KitchenTicketItem => ({
    id,
    kitchen_ticket_id: 1,
    order_item_id: id + 10,
    product_id: 300 + id,
    quantity: 1,
    status: 'pending',
  });
  const ticket = (
    status: KitchenTicket['status'],
    extra: Partial<KitchenTicket> = {},
  ): KitchenTicket => ({
    id: 1,
    store_id: 10,
    order_id: 2,
    status,
    fired_at: new Date().toISOString(),
    items: [dish(1), dish(2)],
    ...extra,
  });

  beforeEach(() => {
    confirmStatusChange.set(false);
    start = jasmine.createSpy('start');
    setItemReady = jasmine.createSpy('setItemReady');
    reconcile = jasmine.createSpy('reconcileConfirmedTicket');
    printOnPreparation = jasmine.createSpy('printOnPreparation');
    printTickets = jasmine.createSpy('printTickets');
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
            // QUI-1457 — aquí se prueba el toque directo: confirmación apagada.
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
            heartbeat: () => of(null),
            clearStation: () => undefined,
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
        { provide: KitchenTicketsService, useValue: { start, setItemReady } },
        {
          provide: ToastService,
          useValue: { success: () => undefined, error: () => undefined, warning: () => undefined },
        },
        { provide: DialogService, useValue: { confirm: () => Promise.resolve(true) } },
        { provide: RecipesService, useValue: {} },
        { provide: StoreSettingsFacade, useValue: { settings: signal(null) } },
        {
          provide: KitchenTicketPrintService,
          useValue: { canPrintTickets: () => true, printOnPreparation, printTickets },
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

  it('«Iniciar» con print_comanda: aplica el cambio y luego imprime en este KDS', () => {
    const response = new Subject<KitchenTicket>();
    start.and.returnValue(response);
    const page = board(ticket('pending'));

    page.startTicket(ticket('pending'));
    expect(printOnPreparation).not.toHaveBeenCalled();
    response.next(ticket('in_preparation', { print_comanda: true }));

    expect(reconcile).toHaveBeenCalled();
    expect(printOnPreparation).toHaveBeenCalledOnceWith(1);
  });

  it('sin print_comanda (otro KDS ya la imprimió, o no es híbrido) no imprime', () => {
    start.and.returnValue(of(ticket('in_preparation')));
    const page = board(ticket('pending'));
    page.startTicket(ticket('pending'));
    expect(reconcile).toHaveBeenCalled();
    expect(printOnPreparation).not.toHaveBeenCalled();
  });

  it('el primer plato de un ticket pendiente también imprime cuando el backend lo indica', () => {
    setItemReady.and.returnValue(of(ticket('in_preparation', { print_comanda: true })));
    const page = board(ticket('pending'));
    page.toggleTicketItem(dish(1));
    expect(printOnPreparation).toHaveBeenCalledOnceWith(1);
  });

  it('si iniciar falla no se imprime nada', () => {
    start.and.returnValue(throwError(() => ({ code: 'KITCHEN_TICKET_INVALID_STATE' })));
    const page = board(ticket('pending'));
    page.startTicket(ticket('pending'));
    expect(printOnPreparation).not.toHaveBeenCalled();
  });

  it('QUI-1504: confirmada en la ventana, la comanda se imprime aunque ya se haya salido del tablero', () => {
    confirmStatusChange.set(true);
    const response = new Subject<KitchenTicket>();
    start.and.returnValue(response);
    tickets.set([ticket('pending')]);
    const fixture = TestBed.createComponent(KdsBoardPageComponent);
    fixture.componentInstance.startTicket(ticket('pending'));
    fixture.componentInstance.confirmStatusChange({ kind: 'ticket' });
    fixture.destroy();
    response.next(ticket('in_preparation', { print_comanda: true }));
    expect(printOnPreparation).toHaveBeenCalledOnceWith(1);
  });

  it('«Reimprimir comanda» del detalle imprime manualmente ese ticket', () => {
    const page = board(ticket('in_preparation'));
    page.reprintTicket(ticket('in_preparation'));
    expect(printTickets).toHaveBeenCalledOnceWith([1]);
  });
});
