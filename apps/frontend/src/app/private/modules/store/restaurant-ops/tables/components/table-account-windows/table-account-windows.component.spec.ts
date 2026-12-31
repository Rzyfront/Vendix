import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ActivatedRoute, Router } from '@angular/router';
import { of, throwError } from 'rxjs';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { DialogService, ToastService } from '../../../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency';
import { StoreOrdersService } from '../../../../orders/services/store-orders.service';
import { PosTicketService } from '../../../../pos/services/pos-ticket.service';
import { SaleTicketAutoPrintService } from '../../../../pos/services/sale-ticket-auto-print.service';
import { KdsSseService, KitchenTicketsService } from '../../../kds/services';
import { LIVE_RELOAD_WINDOW_MS } from '../../account/table-account-actions.base';
import type { Table, TableSession } from '../../interfaces';
import { TableSessionPageComponent } from '../../pages/table-session-page/table-session-page.component';
import { AdminTablesSseService } from '../../services/admin-tables-sse.service';
import { TablesService } from '../../services/tables.service';
import { QuickStatusModalComponent } from '../quick-status-modal/quick-status-modal.component';
import { TransferTableModalComponent } from '../transfer-table-modal/transfer-table-modal.component';
import { TableAccountWindowsComponent } from './table-account-windows.component';

/** La cuenta real y sus dos ventanas de mesa; el resto de ventanas no se pinta. */
describe('TableAccountWindowsComponent: otro equipo cambia la cuenta con una ventana abierta', () => {
  let fixture: ComponentFixture<TableAccountWindowsComponent>;
  let account: TableSessionPageComponent;
  let api: jasmine.SpyObj<TablesService>;
  let toast: jasmine.SpyObj<ToastService>;
  const itemsSeq = signal(0);
  const sseEvent = signal<unknown>(null);
  let received = 0;

  const table = (id: number, status: Table['status']) =>
    ({ id, store_id: 1, name: `Mesa ${id}`, zone: null, status }) as Table;

  /** Cada lectura del servidor trae objetos nuevos, como en la app. */
  const session = (total: number, tableId = 2) =>
    ({
      id: 7, store_id: 1, table_id: tableId, order_id: 30, opened_by: 4,
      opened_at: '2026-12-25T12:00:00Z', closed_at: null, guest_count: 2,
      table: { id: tableId, name: `Mesa ${tableId}`, zone: null, status: 'occupied' },
      order: {
        id: 30, state: 'pending', grand_total: String(total), subtotal_amount: String(total),
        tax_amount: '0', discount_amount: '0', balance_due: total, order_items: [],
      },
    }) as unknown as TableSession;

  const settle = () => {
    jasmine.clock().tick(LIVE_RELOAD_WINDOW_MS);
    fixture.detectChanges();
  };
  const productsNotice = () => {
    itemsSeq.set(++received);
    fixture.detectChanges();
    settle();
  };
  const paymentNotice = () => {
    sseEvent.set({ type: 'payment.confirmed', data: { table_session_id: 7 } });
    fixture.detectChanges();
    settle();
  };
  const child = <T>(selector: string): T =>
    fixture.debugElement.children.find((c) => c.name === selector)!.componentInstance as T;
  const transfer = () => child<TransferTableModalComponent>('app-transfer-table-modal');
  const status = () => child<QuickStatusModalComponent>('app-quick-status-modal');
  const chargeTotal = () =>
    (fixture.nativeElement.querySelector('app-table-payment-modal') as unknown as { total: number }).total;

  beforeEach(async () => {
    jasmine.clock().install();
    received = 0;
    itemsSeq.set(0);
    sseEvent.set(null);
    api = jasmine.createSpyObj('TablesService', [
      'getSession', 'getFloorMap', 'getFinancialSplit', 'listPayments', 'transferSession',
    ]);
    Object.defineProperty(api, 'floorTables', { value: signal<Table[]>([]) });
    api.getSession.and.callFake(() => of(session(6000)));
    api.getFinancialSplit.and.returnValue(of(null));
    (api as unknown as { listPayments: jasmine.Spy }).listPayments.and.returnValue(of([]));
    api.getFloorMap.and.callFake(() => of([table(2, 'occupied'), table(8, 'available'), table(9, 'available')]));
    toast = jasmine.createSpyObj('ToastService', ['success', 'error', 'warning', 'info']);
    await TestBed.configureTestingModule({
      imports: [TableSessionPageComponent, TableAccountWindowsComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: TablesService, useValue: api },
        { provide: ToastService, useValue: toast },
        { provide: SaleTicketAutoPrintService, useValue: { afterCharge: () => Promise.resolve() } },
        { provide: PosTicketService, useValue: {} },
        { provide: KitchenTicketsService, useValue: {} },
        { provide: KdsSseService, useValue: { tickets: signal([]), connect: () => {}, refreshSnapshot: () => Promise.resolve([]) } },
        { provide: AdminTablesSseService, useValue: {
          lastEvent: sseEvent, connect: () => {}, disconnect: () => {},
          currentSeq: () => received, accountChangeSeq: () => itemsSeq(),
        } },
        { provide: CurrencyFormatService, useValue: { format: (v: number) => `$${v}` } },
        { provide: StoreSettingsFacade, useValue: { settings: signal({ restaurant: { enable_table_checkout: true } }) } },
        { provide: AuthFacade, useValue: { isHospitality: () => false, userPermissions: () => [], userRoles: () => [] } },
        { provide: DialogService, useValue: {} },
        { provide: ActivatedRoute, useValue: { snapshot: { paramMap: { get: () => '7' } } } },
        { provide: Router, useValue: {} },
        { provide: StoreOrdersService, useValue: {} },
      ],
    })
      .overrideComponent(TableSessionPageComponent, { set: { template: '', imports: [] } })
      .overrideComponent(TableAccountWindowsComponent, {
        set: { imports: [TransferTableModalComponent, QuickStatusModalComponent], schemas: [NO_ERRORS_SCHEMA] },
      })
      .overrideComponent(TransferTableModalComponent, { set: { template: '', imports: [] } })
      .overrideComponent(QuickStatusModalComponent, { set: { template: '', imports: [] } })
      .compileComponents();
    account = TestBed.createComponent(TableSessionPageComponent).componentInstance;
    fixture = TestBed.createComponent(TableAccountWindowsComponent);
    fixture.componentRef.setInput('account', account);
    account.loadSession(7);
    fixture.detectChanges();
    settle();
    api.getSession.and.callFake(() => of(session(10000)));
    api.getSession.calls.reset();
    api.getFloorMap.calls.reset();
  });
  afterEach(() => {
    fixture.destroy();
    jasmine.clock().uninstall();
  });

  for (const [name, notice] of [['productos', productsNotice], ['pago', paymentNotice]] as const) {
    it(`«Cambiar de mesa» conserva la mesa elegida y no recarga la lista con un aviso de ${name}`, () => {
      account.isTransferOpen.set(true);
      fixture.detectChanges();
      transfer().select(table(8, 'available'));

      notice();

      expect(api.getSession).toHaveBeenCalled();
      expect(transfer().selectedId()).toBe(8);
      expect(transfer().canConfirm()).toBeTrue();
      expect(api.getFloorMap).toHaveBeenCalledTimes(1);
      // La cuenta y la ventana de cobro sí se ponen al día.
      expect(account.amountToCharge()).toBe(10000);
      expect(chargeTotal()).toBe(10000);
    });

    it(`«Estado de la mesa» conserva el estado elegido con un aviso de ${name}`, () => {
      account.openQuickStatusModal(false);
      fixture.detectChanges();
      status().onStatusChange('cleaning');

      notice();

      expect(api.getSession).toHaveBeenCalled();
      expect(status().selectedStatus()).toBe('cleaning');
      expect(status().canSubmit()).toBeTrue();
      expect(account.amountToCharge()).toBe(10000);
    });
  }

  it('si la cuenta pasa a otra mesa, las dos ventanas empiezan limpias', () => {
    account.isTransferOpen.set(true);
    account.openQuickStatusModal(false);
    fixture.detectChanges();
    transfer().select(table(8, 'available'));
    status().onStatusChange('cleaning');
    api.getSession.and.callFake(() => of(session(6000, 9)));

    productsNotice();

    expect(transfer().selectedId()).toBeNull();
    expect(api.getFloorMap).toHaveBeenCalledTimes(2);
    expect(status().selectedStatus()).toBeNull();
  });

  it('si la mesa elegida dejó de estar disponible, el servidor frena y se dice', () => {
    account.isTransferOpen.set(true);
    fixture.detectChanges();
    transfer().select(table(8, 'available'));
    productsNotice();
    api.transferSession.and.returnValue(throwError(() => 'La mesa está reservada'));

    transfer().confirm();

    expect(api.transferSession).toHaveBeenCalledOnceWith(2, 8);
    expect(toast.error).toHaveBeenCalledOnceWith('La mesa está reservada');
    expect(account.isTransferOpen()).toBeTrue();
  });

  it('al cerrar y volver a abrir empieza limpia y con la lista al día', () => {
    account.isTransferOpen.set(true);
    account.openQuickStatusModal(false);
    fixture.detectChanges();
    transfer().select(table(8, 'available'));
    status().onStatusChange('cleaning');

    transfer().close();
    status().close();
    fixture.detectChanges();
    account.isTransferOpen.set(true);
    account.openQuickStatusModal(false);
    fixture.detectChanges();

    expect(transfer().selectedId()).toBeNull();
    expect(api.getFloorMap).toHaveBeenCalledTimes(2);
    expect(status().selectedStatus()).toBeNull();
  });
});
