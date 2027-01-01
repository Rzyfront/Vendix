import { SaleTicketAutoPrintService } from '../../../../pos/services/sale-ticket-auto-print.service';
import { OverlayContainer } from '@angular/cdk/overlay';
import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { of, Subject, throwError } from 'rxjs';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { DialogService, ToastService } from '../../../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { PanelHistoryService } from '../../../../../../../shared/services/panel-history.service';
import { LodgingReservationsService } from '../../../../hospitality/reservations/services/lodging-reservations.service';
import { StoreOrdersService } from '../../../../orders/services/store-orders.service';
import { PosTicketService } from '../../../../pos/services/pos-ticket.service';
import { KdsSseService, KitchenTicketsService } from '../../../kds/services';
import type { FirePreview } from '../../../kds/interfaces';
import { KitchenTicketPrintService } from '../../../kds/services/kitchen-ticket-print.service';
import type { PaymentPendingView, PayTableSessionResult, SplitResult, Table, TableSession, TableSessionOrderItem } from '../../interfaces';
import { AdminTablesSseService } from '../../services/admin-tables-sse.service';
import { LoyaltyCounterService } from '../../../../loyalty-counter/loyalty-counter.service';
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
const PENDING = {
  id: 9, order_id: 30, amount: '20000', currency: 'COP', state: 'pending', created_at: '', transaction_id: null,
  method: { store_payment_method_id: 3, type: 'bank_transfer', display_name: 'Transferencia' },
} as PaymentPendingView;
const PAYMENT = { store_payment_method_id: 3, amount_received: 20000 } as TablePaymentSubmit;

describe('TableQuickActionsComponent (QUI-1389)', () => {
  let fixture: ComponentFixture<TableQuickActionsComponent>;
  let host: TableQuickActionsComponent;
  let anchor: HTMLButtonElement;
  let api: jasmine.SpyObj<TablesService>;
  let kitchen: jasmine.SpyObj<KitchenTicketsService>;
  let toast: jasmine.SpyObj<ToastService>;
  let dialog: jasmine.SpyObj<DialogService>;
  let router: { navigate: jasmine.Spy; url: string };
  let finishScreen: jasmine.Spy;
  let saleTicket: jasmine.SpyObj<SaleTicketAutoPrintService>;
  let permissions: ReturnType<typeof signal<string[]>>;
  let lastEvent: ReturnType<typeof signal<unknown>>;
  let settings: ReturnType<typeof signal<object>>;
  let changed: number;
  let finished: number;
  let leaving: number;

  beforeEach(async () => {
    api = jasmine.createSpyObj('TablesService', [
      'getSession', 'getFinancialSplit', 'payTableSession', 'closeSession', 'getFloorMap', 'getOrderReassignmentEvidence',
      'listPendingPayments',
    ]);
    Object.defineProperty(api, 'floorTables', { value: signal([]) });
    api.getSession.and.returnValue(of(session()));
    api.getFinancialSplit.and.returnValue(of(null));
    api.listPendingPayments.and.returnValue(of([]));
    lastEvent = signal<unknown>(null);
    toast = jasmine.createSpyObj('ToastService', ['success', 'error', 'warning', 'info']);
    kitchen = jasmine.createSpyObj('KitchenTicketsService', ['previewFire', 'fireOrderItems']);
    dialog = jasmine.createSpyObj('DialogService', ['confirm', 'confirmChoice']);
    router = { navigate: jasmine.createSpy('navigate').and.resolveTo(true), url: '/admin/restaurant-ops/tables' };
    finishScreen = jasmine.createSpy('finish');
    saleTicket = jasmine.createSpyObj('SaleTicketAutoPrintService', ['afterCharge', 'trackTransfer']);
    permissions = signal([
      'store:table_sessions:read', 'store:table_sessions:update', 'store:pos:access', 'store:orders:read',
      'store:tables:update', 'store:kitchen_fire:read', 'store:kitchen_fire:create',
    ]);
    settings = signal<object>({ restaurant: { enable_table_checkout: true } });
    await TestBed.configureTestingModule({
      imports: [TableQuickActionsComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: LoyaltyCounterService, useValue: { open: () => false } },
        { provide: TablesService, useValue: api },
        { provide: SaleTicketAutoPrintService, useValue: saleTicket },
        { provide: ToastService, useValue: toast },
        { provide: DialogService, useValue: dialog },
        { provide: Router, useValue: router },
        { provide: PanelHistoryService, useValue: { finish: finishScreen } },
        { provide: KitchenTicketsService, useValue: kitchen },
        { provide: KitchenTicketPrintService, useValue: {} },
        { provide: KdsSseService, useValue: { tickets: signal([]) } },
        { provide: AdminTablesSseService, useValue: { lastEvent, currentSeq: () => 0, accountChangeSeq: () => 0 } },
        { provide: CurrencyFormatService, useValue: { format: (v: number) => `$${v}` } },
        { provide: PosTicketService, useValue: jasmine.createSpyObj('p', ['printOrderTicket']) },
        { provide: StoreOrdersService, useValue: jasmine.createSpyObj('o', ['flowConfirmDelivery']) },
        { provide: LodgingReservationsService, useValue: {} },
        {
          provide: StoreSettingsFacade,
          useValue: { settings },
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

  async function open(table = TABLE): Promise<void> {
    anchor = document.createElement('button');
    document.body.appendChild(anchor);
    fixture = TestBed.createComponent(TableQuickActionsComponent);
    fixture.componentRef.setInput('table', table);
    fixture.componentRef.setInput('anchor', anchor);
    host = fixture.componentInstance;
    changed = 0;
    finished = 0;
    leaving = 0;
    host.changed.subscribe(() => changed++);
    host.finished.subscribe(() => finished++);
    host.leaving.subscribe(() => leaving++);
    fixture.detectChanges();
    await fixture.whenStable();
  }

  afterEach(() => {
    fixture?.destroy();
    anchor?.remove();
    TestBed.inject(OverlayContainer).ngOnDestroy();
  });

  const ids = () => host.actions().map((a) => a.id);
  const shown = () =>
    Array.from(document.querySelectorAll<HTMLElement>('[data-testid="table-actions-menu"] [role="menuitem"]'))
      .map((item) => item.dataset['action']);
  const withSummary = (account: object, sessionPatch: object = {}): Table => ({
    ...TABLE,
    active_session: {
      ...TABLE.active_session!, ...sessionPatch, account: { ...TABLE.active_session!.account!, ...account },
    },
  });

  it('con productos espera la cuenta: no muestra nada que después desaparezca', async () => {
    const answer = new Subject<TableSession>();
    const division = new Subject<SplitResult | null>();
    api.getSession.and.returnValue(answer);
    api.getFinancialSplit.and.returnValue(division);
    await open();
    expect(host.waiting()).toBeTrue();
    expect(shown()).toEqual([]);
    expect(document.querySelector('[data-testid="table-actions-loading"]')).not.toBeNull();
    // Falta la división: con la cuenta sola todavía no se decide.
    answer.next(PAID);
    await fixture.whenStable();
    expect(shown()).toEqual([]);
    division.next(null);
    await fixture.whenStable();
    expect(shown()).toEqual(['transfer', 'customer', 'print', 'view-order', 'close']);
    expect(changed).toBe(0);
  });

  it('un aviso en vivo antes de saber la división no adelanta opciones', async () => {
    const division = new Subject<SplitResult | null>();
    api.getFinancialSplit.and.returnValue(division);
    await open();
    lastEvent.set({ type: 'payment.confirmed', data: { table_session_id: 7 } });
    await fixture.whenStable();
    expect(host.session()).not.toBeNull();
    expect(ids()).toEqual([]);
  });

  it('cuenta vacía: sale al instante con el resumen y no cambia al llegar la cuenta', async () => {
    const answer = new Subject<TableSession>();
    api.getSession.and.returnValue(answer);
    const empty = withSummary({ item_count: 0, money: { grand_total: 0, balance_due: 0, payment_state: 'unpaid' } });
    await open(empty);
    const before = shown();
    expect(before).toEqual(['add-items', 'transfer', 'customer', 'view-order', 'close']);
    answer.next(session({}, { order_items: [], grand_total: '0', balance_due: 0 }));
    await fixture.whenStable();
    expect(shown()).toEqual(before);
  });

  it('con alias o cliente no ofrece opción de cliente', async () => {
    api.getSession.and.returnValue(of(session({}, { customer_alias: 'Ana' })));
    await open();
    expect(ids()).not.toContain('customer');
  });

  it('«Enviar todo a cocina» sale solo con platos por enviar, y los envía todos', async () => {
    const dish = (id: number) => ({ ...ITEM, id, item_type: 'prepared', delivered_at: null });
    api.getSession.and.returnValue(of(session({}, { order_items: [dish(1), dish(2), ITEM] })));
    kitchen.previewFire.and.returnValue(of({ items: [] } as unknown as FirePreview));
    kitchen.fireOrderItems.and.returnValue(new Subject());
    await open(withSummary({ item_count: 3, to_fire_count: 2 }));
    expect(ids()).toContain('fire');
    host.choose('fire');
    expect(kitchen.fireOrderItems).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(kitchen.previewFire.calls.mostRecent().args[0])).toContain('"order_item_ids":[1,2]');

    // Preparados que salen de inventario: el plano no cuenta ninguno por enviar.
    fixture.destroy();
    anchor.remove();
    await open(withSummary({ item_count: 3, to_fire_count: 0 }));
    expect(ids()).not.toContain('fire');
  });

  it('dividida: «Cobrar cuentas» y «Ver cuentas», sin agregar; ya cobrada conserva «Ver cuentas»', async () => {
    const split = (payment_state: string) =>
      ({ split_group_id: 5, accounts: [{ id: 1, role: 'payable', payment_state }] }) as unknown as SplitResult;
    api.getFinancialSplit.and.returnValue(of(split('unpaid')));
    await open();
    expect(host.actions().map((a) => a.label)).toEqual(jasmine.arrayContaining(['Cobrar cuentas', 'Ver cuentas']));
    expect(ids()).not.toContain('add-items');
    host.onFinancialSplitLoaded(split('paid'));
    expect(ids()).toEqual(['split', 'transfer', 'customer', 'print', 'view-order', 'close']);
  });

  it('si no se puede leer la cuenta al abrir, avisa y cierra el menú', async () => {
    api.getSession.and.returnValue(throwError(() => new Error('500')));
    await open();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(host.menuOpen()).toBeFalse();
    expect(finished).toBe(1);
    expect(document.activeElement).toBe(anchor);
  });

  it('si la mesa ya se cerró al abrir el menú, avisa sin ofrecer nada', async () => {
    api.getSession.and.returnValue(of(session({ closed_at: '2026-12-24T12:00:00Z' })));
    await open();
    expect(toast.warning).toHaveBeenCalledOnceWith('Esta mesa ya se cerró en otro equipo.');
    expect(shown()).toEqual([]);
    expect(finished).toBe(1);
  });

  it('si no le queda ninguna opción, avisa y se cierra', async () => {
    permissions.set(['store:table_sessions:read', 'store:pos:access']);
    api.getSession.and.returnValue(of(session({}, { order_items: [] })));
    await open();
    expect(toast.warning).toHaveBeenCalledOnceWith('Esta mesa ya no tiene opciones disponibles.');
    expect([changed, finished]).toEqual([1, 1]);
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

  describe('con un pago del comensal por confirmar', () => {
    const chooseWith = async (id: string, outcome: 'confirm' | 'cancel' | 'dismiss') => {
      await open();
      api.listPendingPayments.and.returnValue(of([PENDING]));
      dialog.confirmChoice.and.resolveTo(outcome);
      host.choose(id);
      expect(host.isPayOpen()).toBeFalse();
      await fixture.whenStable();
      await Promise.resolve();
    };

    it('avisa antes de cobrar, con el monto y el medio, y ofrece revisarlo en la cuenta', async () => {
      await chooseWith('pay', 'confirm');
      const data = dialog.confirmChoice.calls.mostRecent().args[0];
      expect(data.title).toBe('Hay un pago por confirmar');
      expect(data.message).toContain('$20000 (Transferencia)');
      expect(host.isPayOpen()).toBeFalse();
      expect(router.navigate).toHaveBeenCalledOnceWith(['/admin/restaurant-ops/tables/session', 7]);
      expect([leaving, finished]).toEqual([1, 1]);
    });

    it('«Continuar sin revisar» abre el cobro', async () => {
      await chooseWith('pay', 'cancel');
      expect(host.isPayOpen()).toBeTrue();
      expect(router.navigate).not.toHaveBeenCalled();
    });

    it('cerrar el aviso no cobra ni sale del plano', async () => {
      await chooseWith('pay', 'dismiss');
      expect(host.isPayOpen()).toBeFalse();
      expect(router.navigate).not.toHaveBeenCalled();
      expect(finished).toBe(1);
    });

    it('si no se pueden leer los pagos, no abre el cobro', async () => {
      await open();
      api.listPendingPayments.and.returnValue(throwError(() => new Error('500')));
      host.choose('pay');
      expect(host.isPayOpen()).toBeFalse();
      expect(toast.error).toHaveBeenCalledTimes(1);
      expect(host.menuOpen()).toBeTrue();
    });

    it('las acciones que no cobran no lo consultan', async () => {
      await open();
      host.choose('transfer');
      expect(host.isTransferOpen()).toBeTrue();
      expect(api.listPendingPayments).not.toHaveBeenCalled();
    });

    it('si llega con el cobro abierto, avisa una sola vez', async () => {
      await open();
      host.choose('pay');
      api.listPendingPayments.and.returnValue(of([PENDING]));
      for (const type of ['payment.pending', 'table_payment_pending']) {
        lastEvent.set({ type, data: { table_session_id: 7 } });
        await fixture.whenStable();
      }
      expect(toast.warning).toHaveBeenCalledTimes(1);
      expect(host.isPayOpen()).toBeTrue();
    });
  });

  describe('QUI-1519: la tienda no cobra en la mesa', () => {
    beforeEach(() => {
      settings.set({ restaurant: { enable_table_checkout: false } });
      api.getSession.and.returnValue(of(session({}, { has_reported_payments: true })));
    });

    it('quien maneja caja registra lo avisado desde el menú, en el cobro de la orden', async () => {
      permissions.update((own) => [...own, 'store:cash_registers:movements']);
      await open();
      expect(ids()).toContain('register-payment');
      host.choose('register-payment');
      expect(leaving).toBe(1);
      expect(router.navigate).toHaveBeenCalledOnceWith(['/admin/orders', 30], { queryParams: { pagar: 1 } });
    });

    it('el mesero no lo ve', async () => {
      await open();
      expect(ids()).toContain('view-order');
      expect(ids()).not.toContain('register-payment');
    });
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

  it('QUI-1396: los avisos seguidos se juntan, pero elegir «Cobrar» consulta la cuenta en el momento', async () => {
    await open();
    const notify = () => {
      lastEvent.set({ type: 'payment.confirmed', data: { table_session_id: 7 } });
      TestBed.tick();
    };
    api.getSession.calls.reset();
    notify();
    notify();
    notify();
    expect(api.getSession).toHaveBeenCalledTimes(1);

    api.getSession.and.returnValue(of(PAID));
    host.choose('pay');
    expect(api.getSession).toHaveBeenCalledTimes(2);
    expect(host.isPayOpen()).toBeFalse();
    expect(toast.warning).toHaveBeenCalled();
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
      jasmine.any(Function),
    );
    expect(saleTicket.afterCharge).toHaveBeenCalledOnceWith(session().order_id);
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
    expect(saleTicket.afterCharge).not.toHaveBeenCalled();
    expect(api.closeSession).not.toHaveBeenCalled();
    expect(host.busy()).toBeFalse();
  });

  it('si se pierde la respuesta del cobro, el ticket se pide igual', async () => {
    await open();
    host.choose('pay');
    api.payTableSession.and.callFake((_payload, lost) => {
      lost?.();
      return throwError(() => 'Error del servidor');
    });
    host.onPay(PAYMENT);
    expect(saleTicket.afterCharge).toHaveBeenCalledOnceWith(session().order_id, { uncertain: true, since: jasmine.any(Number) });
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

  it('si el cobro entró y la mesa no se pudo cerrar, dice las dos cosas', async () => {
    await open();
    host.choose('pay');
    api.payTableSession.and.returnValue(of({} as PayTableSessionResult));
    api.getSession.and.returnValue(of(PAID));
    api.closeSession.and.returnValue(throwError(() => 'Hay platos en cocina'));
    host.onPay(PAYMENT);
    expect(toast.warning).toHaveBeenCalledOnceWith(
      'Cobro realizado, pero la mesa no se pudo cerrar: Hay platos en cocina',
    );
    expect(toast.error).not.toHaveBeenCalled();
    expect(host.busy()).toBeFalse();
  });

  it('cerrar sin cobrar no habla de un cobro', async () => {
    await open();
    dialog.confirm.and.resolveTo(true);
    api.closeSession.and.returnValue(throwError(() => 'Hay platos en cocina'));
    host.choose('close');
    await fixture.whenStable();
    await Promise.resolve();
    expect(toast.error).toHaveBeenCalledOnceWith('Hay platos en cocina');
    expect(toast.warning).not.toHaveBeenCalled();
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
