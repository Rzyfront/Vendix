import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { KitchenTicketPrintService } from '../../services/kitchen-ticket-print.service';
import { DialogService, ToastService } from '../../../../../../../shared/components/index';
import { RecipesService } from '../../../recipes/services/recipes.service';
import type { KitchenTicket } from '../../interfaces';
import {
  KdsSseService,
  KdsStationsService,
  KdsVoiceService,
  KitchenTicketsService,
} from '../../services';
import { KdsBoardPageComponent } from './kds-board-page.component';

/** QUI-1272 — lo que el tablero le pasa a la voz: lo mismo que muestra. */
describe('KdsBoardPageComponent · voz (QUI-1272)', () => {
  const ticket = (id: number, kds_id: number) =>
    ({ id, kds_id, status: 'pending', business_date: null, items: [] }) as unknown as KitchenTicket;

  const tickets = signal<KitchenTicket[]>([]);
  const snapshotVersion = signal(4);
  const selectedStationId = signal<number | null>(1);
  let voice: { available: () => boolean; enter: jasmine.Spy; observe: jasmine.Spy; leave: jasmine.Spy };

  beforeEach(() => {
    tickets.set([ticket(10, 1), ticket(20, 2)]);
    snapshotVersion.set(4);
    selectedStationId.set(1);
    voice = {
      available: signal(true),
      enter: jasmine.createSpy('enter'),
      observe: jasmine.createSpy('observe'),
      leave: jasmine.createSpy('leave'),
    };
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
            confirmStatusChange: signal(null),
            deliverableTypes: signal(null),
            snapshotVersion,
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
        { provide: KdsVoiceService, useValue: voice },
        { provide: KitchenTicketsService, useValue: {} },
        { provide: ToastService, useValue: {} },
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
  });

  const observed = () => {
    const view = voice.observe.calls.mostRecent().args[0];
    return { stationId: view.stationId, ids: view.tickets.map((t: KitchenTicket) => t.id) };
  };

  it('avisa la entrada, pasa solo los tickets de la estación que muestra y avisa la salida', () => {
    const fixture = TestBed.createComponent(KdsBoardPageComponent);
    expect(voice.enter).toHaveBeenCalledOnceWith(4);

    fixture.detectChanges();
    expect(observed()).toEqual({ stationId: 1, ids: [10] });

    tickets.update((list) => [...list, ticket(11, 1), ticket(21, 2)]);
    fixture.detectChanges();
    expect(observed()).toEqual({ stationId: 1, ids: [10, 11] });

    selectedStationId.set(2);
    fixture.detectChanges();
    expect(observed()).toEqual({ stationId: 2, ids: [20, 21] });

    fixture.destroy();
    expect(voice.leave).toHaveBeenCalledTimes(1);
  });
});
