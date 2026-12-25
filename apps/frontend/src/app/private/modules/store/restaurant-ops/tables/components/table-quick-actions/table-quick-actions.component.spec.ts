import { OverlayContainer } from '@angular/cdk/overlay';
import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { of, Subject, throwError } from 'rxjs';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { DialogService, ToastService } from '../../../../../../../shared/components/index';
import { PanelHistoryService } from '../../../../../../../shared/services/panel-history.service';
import { LodgingReservationsService } from '../../../../hospitality/reservations/services/lodging-reservations.service';
import { StoreOrdersService } from '../../../../orders/services/store-orders.service';
import { PosTicketService } from '../../../../pos/services/pos-ticket.service';
import { KdsSseService, KitchenTicketsService } from '../../../kds/services';
import { KitchenTicketPrintService } from '../../../kds/services/kitchen-ticket-print.service';
import type { PayTableSessionResult, Table, TableSession, TableSessionOrderItem } from '../../interfaces';
import { AdminTablesSseService } from '../../services/admin-tables-sse.service';
import { TablesService } from '../../services/tables.service';
import { TableAccountWindowsComponent } from '../table-account-windows/table-account-windows.component';
import type { TablePaymentSubmit } from '../table-payment-modal/table-payment-modal.component';
import { TableQuickActionsComponent } from './table-quick-actions.component';

const TABLE = {
  id: 2, store_id: 1, name: 'Mesa 2', zone: null, capacity: 4, status: 'occupied',
  pos_x: null, pos_y: null, created_at: '', updated_at: '',
  active_session: {
    id: 7, order_id: 30, opened_by: 4, waiter: null, opened_at: '', closed_at: null, guest_count: 2,
    account: {
      item_count: 1, to_fire_count: 0, in_kitchen_count: 0, to_deliver_count: 0,
      money: { grand_total: 20000, balance_due: 20000, payment_state: 'unpaid' },
    },
  },
} as Table;

const ITEM = {
  id: 1, product_id: 1, product_name: 'Plato', quantity: 1, unit_price: '20000', total_price: '20000',
  inventory_consumed_at_fire: false, item_type: 'physical', delivered_at: '2026-12-24T12:00:00Z',
  cancelled_at: null, kitchen_ticket_items: [],
} as unknown as TableSessionOrderItem;

const session = (patch: Partial<TableSession> = {}, order: object = {}): TableSession => ({
  id: 7, store_id: 1, table_id: 2, order_id: 30, opened_by: 4, opened_at: '', closed_at: null, guest_count: 2,
  table: { id: 2, name: 'Mesa 2', zone: null, status: 'occupied' },
  order: {
    id: 30, state: 'draft', grand_total: '20000', subtotal_amount: '20000', tax_amount: '0', discount_amount: '0',
    has_settled_payment: false, balance_due: 20000, order_items: [ITEM], ...order,
  },
  ...patch,
});
const PAID = session({ paid_at: '2026-12-24T12:00:00Z' }, { has_settled_payment: true, balance_due: 0 });
const PAYMENT = { store_payment_method_id: 3, amount_received: 20000 } as TablePaymentSubmit;

describe('TableQuickActionsComponent (QUI-1389)', () => {
  let fixture: ComponentFixture<TableQuickActionsComponent>;
  let host: TableQuickActionsComponent;
  let anchor: HTMLButtonElement;
  let api: jasmine.SpyObj<TablesService>;
  let toast: jasmine.SpyObj<ToastService>;
  let dialog: jasmine.SpyObj<DialogService>;
  let router: { navigate: jasmine.Spy; url: string };
  let finishScreen: jasmine.Spy;
  let permissions: ReturnType<typeof signal<string[]>>;
  let changed: number;
  let finished: number;

  beforeEach(async () => {
    api = jasmine.createSpyObj('TablesService', [
      'getSession', 'getFinancialSplit', 'payTableSession', 'closeSession', 'getFloorMap', 'getOrderReassignmentEvidence',
    ]);
    Object.defineProperty(api, 'floorTables', { value: signal([]) });
    api.getSession.and.returnValue(of(session()));
    api.getFinancialSplit.and.returnValue(of(null));
    toast = jasmine.createSpyObj('ToastService', ['success', 'error', 'warning', 'info']);
    dialog = jasmine.createSpyObj('DialogService', ['confirm']);
    router = { navigate: jasmine.createSpy('navigate').and.resolveTo(true), url: '/admin/restaurant-ops/tables' };
    finishScreen = jasmine.createSpy('finish');
    permissions = signal([
      'store:table_sessions:read', 'store:table_sessions:update', 'store:pos:access', 'store:orders:read',
      'store:tables:update', 'store:kitchen_fire:read', 'store:kitchen_fire:create',
    ]);
    await TestBed.configureTestingModule({
      imports: [TableQuickActionsComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: TablesService, useValue: api },
        { provide: ToastService, useValue: toast },
        { provide: DialogService, useValue: dialog },
        { provide: Router, useValue: router },
        { provide: PanelHistoryService, useValue: { finish: finishScreen } },
        { provide: KitchenTicketsService, useValue: jasmine.createSpyObj('k', ['previewFire', 'fireOrderItems']) },
        { provide: KitchenTicketPrintService, useValue: {} },
        { provide: KdsSseService, useValue: { tickets: signal([]) } },
        { provide: AdminTablesSseService, useValue: { lastEvent: signal(null) } },
        { provide: PosTicketService, useValue: jasmine.createSpyObj('p', ['printOrderTicket']) },
        { provide: StoreOrdersService, useValue: jasmine.createSpyObj('o', ['flowConfirmDelivery']) },
        { provide: LodgingReservationsService, useValue: {} },
        {
          provide: StoreSettingsFacade,
          useValue: { settings: signal({ restaurant: { enable_table_checkout: true } }) },
        },
        {
          provide: AuthFacade,
          useValue: { isHospitality: () => false, userPermissions: permissions, userRoles: signal([]) },
        },
      ],
    })
      .overrideComponent(TableQuickActionsComponent, {
        remove: { imports: [TableAccountWindowsComponent] },
        add: { schemas: [NO_ERRORS_SCHEMA] },
      })
      .compileComponents();
  });

  async function open(): Promise<void> {
    anchor = document.createElement('button');
    document.body.appendChild(anchor);
    fixture = TestBed.createComponent(TableQuickActionsComponent);
    fixture.componentRef.setInput('table', TABLE);
    fixture.componentRef.setInput('anchor', anchor);
    host = fixture.componentInstance;
    changed = 0;
    finished = 0;
    host.changed.subscribe(() => changed++);
    host.finished.subscribe(() => finished++);
    fixture.detectChanges();
    await fixture.whenStable();
  }

  afterEach(() => {
    fixture?.destroy();
    anchor?.remove();
    TestBed.inject(OverlayContainer).ngOnDestroy();
  });

  it('sale al instante con el resumen y se corrige con la cuenta', async () => {
    const answer = new Subject<TableSession>();
    api.getSession.and.returnValue(answer);
    await open();
    const pay = () => host.actions().find((a) => a.id === 'pay')!;
    expect(pay().disabled).toBeFalse();
    answer.next(PAID);
    expect(pay()).toEqual(jasmine.objectContaining({ disabled: true, disabledReason: 'La cuenta ya está pagada' }));
    expect(changed).toBe(0);
  });

  it('elegir «Cobrar» vuelve a consultar la cuenta y abre el cobro sobre el plano', async () => {
    await open();
    api.getSession.calls.reset();
    host.choose('pay');
    expect(api.getSession).toHaveBeenCalledOnceWith(7);
    expect(host.isPayOpen()).toBeTrue();
    expect(host.menuOpen()).toBeFalse();
    expect(router.navigate).not.toHaveBeenCalled();
  });

  it('si otra persona cobró con el menú abierto, avisa y no abre el cobro', async () => {
    await open();
    api.getSession.and.returnValue(of(PAID));
    host.choose('pay');
    expect(host.isPayOpen()).toBeFalse();
    expect(api.payTableSession).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalledOnceWith('La cuenta ya está pagada');
    expect(changed).toBe(1);
  });

  it('si otra persona cerró la mesa, avisa, refresca el plano y termina', async () => {
    await open();
    api.getSession.and.returnValue(of(session({ closed_at: '2026-12-24T12:00:00Z' })));
    host.choose('close');
    expect(dialog.confirm).not.toHaveBeenCalled();
    expect(toast.warning).toHaveBeenCalledOnceWith('Esta mesa ya se cerró en otro equipo.');
    expect([changed, finished]).toEqual([1, 1]);
  });

  it('si la cuenta se pasó a otra mesa, no actúa sobre ella', async () => {
    await open();
    api.getSession.and.returnValue(
      of(session({ table_id: 5, table: { id: 5, name: 'Mesa 5', zone: null, status: 'occupied' } })),
    );
    host.choose('pay');
    expect(host.isPayOpen()).toBeFalse();
    expect(toast.warning).toHaveBeenCalledOnceWith('Esta cuenta ya está en Mesa 5.');
  });

  it('sin poder leer la cuenta o su división no hace nada y deja reintentar', async () => {
    await open();
    api.getFinancialSplit.and.returnValue(throwError(() => new Error('500')));
    host.choose('pay');
    expect(host.isPayOpen()).toBeFalse();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(host.menuOpen()).toBeTrue();
    expect(host.checking()).toBeNull();
  });

  it('cobra con los mismos datos que la cuenta; todo entregado, cierra y sigue en el plano', async () => {
    await open();
    host.choose('pay');
    api.payTableSession.and.returnValue(of({} as PayTableSessionResult));
    api.getSession.and.returnValue(of(PAID));
    api.closeSession.and.returnValue(of({ ...PAID, closed_at: '2026-12-24T12:01:00Z' }));
    host.onPay(PAYMENT);
    expect(api.payTableSession).toHaveBeenCalledOnceWith(
      jasmine.objectContaining({
        table_session_id: 7, store_payment_method_id: 3, total_amount: 20000, expected_amount_due: 20000,
      }),
    );
    expect(api.closeSession).toHaveBeenCalledOnceWith(7);
    expect(finished).toBe(1);
    expect(changed).toBeGreaterThan(0);
    expect(host.busy()).toBeFalse();
    expect(router.navigate).not.toHaveBeenCalled();
    // Sacar el plano del historial rompería «Atrás».
    expect(finishScreen).not.toHaveBeenCalled();
  });

  it('un cobro rechazado avisa y no cierra la mesa', async () => {
    await open();
    host.choose('pay');
    api.payTableSession.and.returnValue(throwError(() => 'La cuenta cambió'));
    host.onPay(PAYMENT);
    expect(toast.error).toHaveBeenCalledOnceWith('La cuenta cambió');
    expect(api.closeSession).not.toHaveBeenCalled();
    expect(host.busy()).toBeFalse();
  });

  it('mientras se decide si cerrar tras cobrar, está ocupado; «No cerrar» termina en el plano', async () => {
    await open();
    host.choose('pay');
    api.payTableSession.and.returnValue(of({} as PayTableSessionResult));
    const pending = session({ paid_at: 'x' }, {
      has_settled_payment: true, balance_due: 0, order_items: [{ ...ITEM, delivered_at: null }],
    });
    api.getSession.and.returnValue(of(pending));
    let answer!: (ok: boolean) => void;
    dialog.confirm.and.returnValue(new Promise<boolean>((resolve) => (answer = resolve)));
    host.onPay(PAYMENT);
    expect(host.busy()).toBeTrue();
    answer(false);
    await Promise.resolve();
    expect(host.busy()).toBeFalse();
    expect(finished).toBe(1);
    expect(api.closeSession).not.toHaveBeenCalled();
  });

  it('«Ver orden» abre el detalle con regreso al plano', async () => {
    await open();
    host.choose('view-order');
    expect(router.navigate).toHaveBeenCalledOnceWith(['/admin/orders', 30], {
      queryParams: { return_to: '/admin/restaurant-ops/tables' },
    });
  });

  it('sin permiso de cobro no aparece «Cobrar» ni se puede pedir', async () => {
    permissions.set(['store:table_sessions:read', 'store:table_sessions:update']);
    await open();
    expect(host.actions().map((a) => a.id)).not.toContain('pay');
    api.getSession.calls.reset();
    host.choose('pay');
    expect(api.getSession).not.toHaveBeenCalled();
  });

  it('cerrar el menú sin elegir no toca nada', async () => {
    await open();
    document.querySelector<HTMLElement>('.cdk-overlay-backdrop')!.click();
    await fixture.whenStable();
    expect([changed, finished]).toEqual([0, 1]);
    expect(document.querySelector('[data-testid="table-actions-menu"]')).toBeNull();
  });
});
