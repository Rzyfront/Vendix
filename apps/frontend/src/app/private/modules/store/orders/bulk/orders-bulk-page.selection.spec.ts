import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject, of } from 'rxjs';

import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { PanelHistoryService } from '../../../../../shared/services/panel-history.service';
import { ReportDownloadService } from '../../../../../shared/services/report-download.service';
import { CustomersService } from '../../customers/services/customers.service';
import { PlanillasRutasService } from '../../planillas-rutas/services/planillas-rutas.service';
import { KitchenTicketPrintService } from '../../restaurant-ops/kds/services/kitchen-ticket-print.service';
import type { OrderFilterSelection } from '../interfaces/order.interface';
import { StoreOrdersService } from '../services/store-orders.service';
import { OrdersBulkDocumentsService } from './orders-bulk-documents.service';
import { OrdersBulkPageComponent } from './orders-bulk-page.component';
import { OrdersBulkPrintService } from './orders-bulk-print.service';
import {
  EMPTY_BULK_ORDER_OPTIONS,
  IDLE_BULK_ORDERS_PROGRESS,
} from './orders-bulk.interface';
import { OrdersBulkService } from './orders-bulk.service';

describe('OrdersBulkPageComponent — selección y acciones (QUI-1412)', () => {
  function setup() {
    const selection = new Subject<OrderFilterSelection>();
    const printsTickets = signal(true);
    const denied = signal<string[]>([]);
    const toast = jasmine.createSpyObj('ToastService', [
      'success',
      'warning',
      'error',
    ]);
    const orders = {
      getOrders: () => of({ data: [], pagination: { total: 0 } }),
      getOrderById: (id: string) =>
        of({ id: Number(id), order_number: `O-${id}`, state: 'processing' }),
      getFilterSelection: () => selection,
    };
    TestBed.configureTestingModule({
      imports: [OrdersBulkPageComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: PanelHistoryService, useValue: {} },
        { provide: StoreOrdersService, useValue: orders },
        {
          provide: OrdersBulkService,
          useValue: {
            options: () => of(EMPTY_BULK_ORDER_OPTIONS),
            progress: signal(IDLE_BULK_ORDERS_PROGRESS),
            resetProgress: () => undefined,
          },
        },
        {
          provide: OrdersBulkPrintService,
          useValue: { renderProgress: signal(null) },
        },
        { provide: OrdersBulkDocumentsService, useValue: {} },
        {
          provide: KitchenTicketPrintService,
          useValue: { canPrintTickets: printsTickets },
        },
        { provide: ReportDownloadService, useValue: {} },
        { provide: CustomersService, useValue: {} },
        { provide: PlanillasRutasService, useValue: { listRoutes: () => of([]) } },
        { provide: CurrencyFormatService, useValue: {} },
        {
          provide: AuthFacade,
          useValue: {
            hasPermission: (name: string) => !denied().includes(name),
            storeIndustries: () => ['restaurant'],
          },
        },
        { provide: ToastService, useValue: toast },
      ],
    }).overrideComponent(OrdersBulkPageComponent, {
      set: { template: '', imports: [], styleUrls: [], styles: [] },
    });
    const page = TestBed.createComponent(OrdersBulkPageComponent).componentInstance;
    return { page, selection, printsTickets, denied, toast };
  }
  afterEach(() => TestBed.resetTestingModule());

  const rows = (...ids: number[]) =>
    ids.map((id) => ({
      id,
      order_number: `O-${id}`,
      state: 'processing',
      customer_id: null,
      customer_name: 'Consumidor Final',
      grand_total: 1,
    })) as unknown as OrderFilterSelection['orders'];

  it('toma exactamente las órdenes del filtro y dice que reemplazó las de antes', () => {
    const { page, selection, toast } = setup();
    page.toggleRow(50, true);
    page.selectAllFiltered();
    selection.next({ total: 3, max: 1000, orders: rows(1, 2, 3) });
    expect(page.selectedIdList()).toEqual([1, 2, 3]);
    expect(toast.success.calls.mostRecent().args[0]).toContain(
      'en lugar de las que tenías',
    );
  });

  it('si el filtro pasa del máximo no selecciona una parte', () => {
    const { page, selection, toast } = setup();
    page.toggleRow(50, true);
    page.selectAllFiltered();
    selection.next({ total: 1500, max: 1000, orders: [] });
    expect(page.selectedIdList()).toEqual([50]);
    expect(toast.warning).toHaveBeenCalledTimes(1);
  });

  it('cambiar el filtro deja sin efecto la selección que se estaba pidiendo', () => {
    const { page, selection } = setup();
    page.selectAllFiltered();
    page.onFilterChange({ status: ['finished'] });
    expect(selection.observed).toBeFalse();
    expect(page.selectedCount()).toBe(0);
  });

  it('sin permiso de crear remisiones ofrece asignar mensajero y lo advierte', () => {
    const { page, denied } = setup();
    expect(page.canCreateNotes()).toBeTrue();
    denied.set(['store:dispatch_notes:create']);
    expect(page.canCreateNotes()).toBeFalse();
    expect(
      page.allowedActions().some((action) => action.id === 'carrier'),
    ).toBeTrue();
  });

  it('las comandas solo se ofrecen si la cocina usa papel', () => {
    const { page, printsTickets } = setup();
    const offered = () =>
      page.allowedActions().some((action) => action.id === 'kitchen-tickets');
    expect(offered()).toBeTrue();
    printsTickets.set(false);
    expect(offered()).toBeFalse();
  });
});
