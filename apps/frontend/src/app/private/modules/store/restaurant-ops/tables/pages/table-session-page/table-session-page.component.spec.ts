import { SaleTicketAutoPrintService } from '../../../../pos/services/sale-ticket-auto-print.service';
import type { LoyaltyReward, LoyaltySaleResult } from '../../../../loyalty-counter/loyalty-counter.model';
import { LoyaltyCounterService } from '../../../../loyalty-counter/loyalty-counter.service';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency';
import { PanelHistoryService } from '../../../../../../../shared/services/panel-history.service';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { PosTicketService } from '../../../../pos/services/pos-ticket.service';
import { ActivatedRoute, Router } from '@angular/router';
import { of, Subject, throwError } from 'rxjs';
import { ACCOUNT_CHANGED_WHILE_CHARGING, LIVE_RELOAD_WINDOW_MS } from '../../account/table-account-actions.base';
import { TableSessionPageComponent } from './table-session-page.component';
import { TablesService, InformalNotesConflictError } from '../../services/tables.service';
import { AdminTablesSseService } from '../../services/admin-tables-sse.service';
import { KitchenTicketsService, KdsSseService } from '../../../kds/services';
import type { FirePreview, FirePreviewItem } from '../../../kds/interfaces';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { DialogService, ToastService } from '../../../../../../../shared/components';
import type { Table, TableSession, TableSessionOrderItem, TableSessionAddItem } from '../../interfaces';
import type { TablePaymentSubmit } from '../../components/table-payment-modal/table-payment-modal.component';
import { StoreOrdersService } from '../../../../orders/services/store-orders.service';

describe('TableSessionPageComponent waiter delivery', () => {
  const permissions = signal<string[]>([]);
  const accountPayments = signal<any[]>([]);
  let component: TableSessionPageComponent;
  let api: jasmine.SpyObj<TablesService>;
  let kitchen: jasmine.SpyObj<KitchenTicketsService>;
  let toast: jasmine.SpyObj<ToastService>;
  let dialog: jasmine.SpyObj<DialogService>;
  let kdsSse: { tickets: ReturnType<typeof signal<unknown[]>>; refreshSnapshot: jasmine.Spy };
  let router: jasmine.SpyObj<Router>;
  let floorTables: ReturnType<typeof signal<Table[]>>;
  let settings: ReturnType<typeof signal<unknown>>;
  let sseEvent: ReturnType<typeof signal<unknown>>;
  let orders: jasmine.SpyObj<StoreOrdersService>;
  let saleTicket: jasmine.SpyObj<SaleTicketAutoPrintService>;
  /** Avisos recibidos y el último que cambió los productos de la orden 30. */
  let received: number;
  let itemsSeq: ReturnType<typeof signal<number>>;

  const item = (id: number, isTakeaway: boolean): TableSessionOrderItem => ({
    id,
    product_id: id,
    product_variant_id: null,
    variant_label: null,
    product_name: `Plato ${id}`,
    quantity: 1,
    unit_price: '10000',
    total_price: '10000',
    inventory_consumed_at_fire: true,
    is_takeaway: isTakeaway,
    delivered_at: null,
    delivered_by_user_id: null,
    cancelled_at: null,
    cancellation_reason: null,
    cancellation_type: null,
    item_type: 'prepared',
    kitchen_ticket_items: [{ id: id + 100, status: 'ready', kitchen_ticket_id: 50 }],
  });

  const session = (items: TableSessionOrderItem[]): TableSession => ({
    id: 7,
    store_id: 1,
    table_id: 2,
    order_id: 30,
    opened_by: 4,
    opened_at: '2026-09-23T12:00:00Z',
    closed_at: null,
    guest_count: 2,
    table: { id: 2, name: 'Mesa 2', zone: null, status: 'cleaning' },
    order: {
      id: 30,
      state: 'pending',
      grand_total: '20000',
      subtotal_amount: '20000',
      tax_amount: '0',
      discount_amount: '0',
      order_items: items,
    },
  });

  beforeEach(async () => {
    permissions.set(['store:payments:validate']);
    accountPayments.set([]);
    api = jasmine.createSpyObj('TablesService', ['markItemDelivered', 'updateItemNotes', 'updateInformalNotes', 'getOrderReassignmentEvidence', 'getSession', 'getFloorMap', 'addItems', 'payTableSession', 'getFinancialSplit', 'cancelOrderItem', 'closeSession']);
    api.getFinancialSplit.and.returnValue(of(null));
    settings = signal<unknown>(null);
    sseEvent = signal<unknown>(null);
    received = 0;
    itemsSeq = signal(0);
    floorTables = signal<Table[]>([]);
    Object.defineProperty(api, 'floorTables', { value: floorTables });
    api.getFloorMap.and.returnValue(of([]));
    kitchen = jasmine.createSpyObj('KitchenTicketsService', ['markDelivered', 'previewFire', 'fireOrderItems']);
    toast = jasmine.createSpyObj('ToastService', ['success', 'error', 'warning', 'info']);
    dialog = jasmine.createSpyObj('DialogService', ['confirm', 'prompt']);
    kdsSse = { tickets: signal([]), refreshSnapshot: jasmine.createSpy().and.resolveTo([]) };
    router = jasmine.createSpyObj('Router', ['navigate']);
    orders = jasmine.createSpyObj('StoreOrdersService', ['flowConfirmDelivery']);
    saleTicket = jasmine.createSpyObj('SaleTicketAutoPrintService', ['afterCharge', 'trackTransfer']);
    await TestBed.configureTestingModule({
      imports: [TableSessionPageComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: PosTicketService, useValue: jasmine.createSpyObj('PosTicketService', ['printOrderTicket']) },
        { provide: TablesService, useValue: api },
        { provide: KitchenTicketsService, useValue: kitchen },
        { provide: KdsSseService, useValue: kdsSse },
        { provide: AdminTablesSseService, useValue: {
          lastEvent: sseEvent, connect: () => {}, disconnect: () => {},
          currentSeq: () => received, accountChangeSeq: (orderId: number) => (orderId === 30 ? itemsSeq() : 0),
        } },
        { provide: CurrencyFormatService, useValue: { format: (v: number) => `$${v}` } },
        { provide: StoreSettingsFacade, useValue: { settings } },
        { provide: AuthFacade, useValue: { isHospitality: () => false, userPermissions: () => permissions(), userRoles: () => [] } },
        { provide: ToastService, useValue: toast },
        { provide: DialogService, useValue: dialog },
        { provide: ActivatedRoute, useValue: { snapshot: { paramMap: { get: () => '7' } } } },
        { provide: Router, useValue: router },
        { provide: StoreOrdersService, useValue: orders },
        { provide: SaleTicketAutoPrintService, useValue: saleTicket },
      ],
    })
      .overrideComponent(TableSessionPageComponent, {
        set: { template: '', imports: [] },
      })
      .compileComponents();
    component = TestBed.createComponent(TableSessionPageComponent).componentInstance;
  });

  it('checks scoped order evidence before exposing a closed-session reassignment action', () => {
    const closed = { ...session([]), closed_at: '2026-09-23T12:10:00Z',
      order: { ...session([]).order!, state: 'draft' } };
    api.getSession.and.returnValue(of(closed));
    api.getOrderReassignmentEvidence.and.returnValue(of({
      id: 30, state: 'draft', total_paid: '0', active_financial_split_id: null,
      payments: [], invoices: [],
    }));

    component.loadSession(7);

    expect(api.getOrderReassignmentEvidence).toHaveBeenCalledOnceWith(30);
    expect(api.getFloorMap).toHaveBeenCalled();
    expect((component as any).canReassignClosedOrder()).toBeTrue();
  });

  it('offers reassignment only for a closed, unpaid draft without financial evidence', () => {
    const closed = { ...session([]), closed_at: '2026-09-23T12:10:00Z', paid_at: null,
      order: { ...session([]).order!, state: 'draft' } };
    component.session.set(closed);
    (component as any).reassignmentEvidence.set({
      id: 30, state: 'draft', total_paid: '0', active_financial_split_id: null,
      payments: [], invoices: [],
    });
    component.reassignmentFloorLoaded.set(true);
    expect((component as any).canReassignClosedOrder()).toBeTrue();
    expect(component.secondaryActions().map((action) => action.id)).toContain('reassign');
    floorTables.set([{ id: 9, store_id: 1, name: 'Mesa 9', zone: null, capacity: 4,
      status: 'occupied', pos_x: null, pos_y: null,
      created_at: '2026-09-23', updated_at: '2026-09-23',
      active_session: { id: 88, order_id: 30, opened_by: 4, waiter: null,
        opened_at: '2026-09-23', closed_at: null, guest_count: 2 },
    }]);
    expect((component as any).canReassignClosedOrder()).toBeFalse();
    floorTables.set([]);
    component.onSecondaryAction('reassign');
    expect(component.tableMoveMode()).toBe('reassign');
    expect(component.isTransferOpen()).toBeTrue();
    component.session.set({ ...closed, closed_at: null });
    expect(component.tableMoveMode()).toBe('reassign');

    component.session.set({ ...closed, paid_at: '2026-09-23T12:11:00Z' });
    expect((component as any).canReassignClosedOrder()).toBeFalse();
    component.session.set(closed);
    (component as any).reassignmentEvidence.set({
      id: 30, state: 'draft', total_paid: '0', active_financial_split_id: null,
      payments: [{ state: 'partially_refunded' }], invoices: [],
    });
    expect((component as any).canReassignClosedOrder()).toBeFalse();
    (component as any).reassignmentEvidence.set({
      id: 30, state: 'draft', total_paid: '0', active_financial_split_id: null,
      payments: [], invoices: [{ status: 'validated' }],
    });
    expect((component as any).canReassignClosedOrder()).toBeFalse();
    expect(component.secondaryActions().map((action) => action.id)).not.toContain('reassign');
  });

  it('switches to the new session and refreshes kitchen snapshot after reassignment', () => {
    const fresh = { ...session([]), id: 88, table_id: 5, closed_at: null };
    api.getSession.and.returnValue(of(fresh));
    component.session.set({ ...session([]), closed_at: '2026-09-23T12:10:00Z' });
    component.isTransferOpen.set(true);

    (component as any).onReassignmentConfirmed(fresh);

    expect(component.session()?.id).toBe(88);
    expect(component.isTransferOpen()).toBeFalse();
    expect(kdsSse.refreshSnapshot).toHaveBeenCalled();
    expect(router.navigate).toHaveBeenCalledWith(['/admin/restaurant-ops/tables/session', 88]);
  });

  it('delivers only the selected takeaway line of a mixed ticket via the order-item seam', () => {
    const takeaway = item(101, true);
    const dineIn = item(102, false);
    const before = session([takeaway, dineIn]);
    const delivered = session([
      { ...takeaway, delivered_at: '2026-09-23T12:05:00Z' },
      dineIn,
    ]);
    const response = new Subject<TableSession>();
    api.markItemDelivered.and.returnValue(response.asObservable());
    component.session.set(before);

    component.markDelivered(takeaway);

    expect(api.markItemDelivered).toHaveBeenCalledOnceWith(7, 101);
    expect(kitchen.markDelivered).not.toHaveBeenCalled();
    expect(component.deliveringItemId()).toBe(101);
    response.next(delivered);
    response.complete();
    expect(component.deliveringItemId()).toBeNull();
    expect(component.session()?.order?.order_items.filter((row) => row.delivered_at != null).map((row) => row.id)).toEqual([101]);
    // The order delivery fact outranks a stale KDS `ready` projection in the
    // returned session; otherwise this row still renders as "Listo".
    expect(component.kitchenStatusFor(delivered.order!.order_items[0])).toBe('delivered');
    expect(component.groupedItems().filter((l) => l.phase === 'delivered').map((l) => l.id)).toEqual([101]);
    expect(toast.success).toHaveBeenCalledOnceWith('Item marcado como entregado');
  });

  it('uses the same item seam for dine-in without calling the KDS endpoint', () => {
    const dineIn = item(102, false);
    api.markItemDelivered.and.returnValue(of(session([dineIn])));
    component.session.set(session([dineIn]));

    component.markDelivered(dineIn);

    expect(api.markItemDelivered).toHaveBeenCalledOnceWith(7, 102);
    expect(kitchen.markDelivered).not.toHaveBeenCalled();
  });

  describe('QUI-1396: respuesta inmediata sin adelantar existencias', () => {
    it('un plato ya descontado en cocina se ve entregado al tocar y vuelve atrás si se rechaza', () => {
      const dish = item(101, false);
      const response = new Subject<TableSession>();
      api.markItemDelivered.and.returnValue(response.asObservable());
      component.session.set(session([dish]));

      component.markDelivered(dish);
      expect(component.isDelivered(dish)).toBeTrue();
      expect(component.canDeliver(dish)).toBeFalse();

      response.error('No se pudo entregar');
      expect(component.isDelivered(dish)).toBeFalse();
      expect(component.canDeliver(dish)).toBeTrue();
      expect(toast.success).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalled();
    });

    it('un producto que descuenta existencias al entregarse espera al servidor', () => {
      const drink = { ...item(102, false), inventory_consumed_at_fire: false };
      const response = new Subject<TableSession>();
      api.markItemDelivered.and.returnValue(response.asObservable());
      component.session.set(session([drink]));

      component.markDelivered(drink);
      expect(component.isDelivered(drink)).toBeFalse();
      expect(component.deliveringItemId()).toBe(102);
    });

    it('varios avisos del mismo cobro piden los pagos dos veces como máximo y queda lo último', () => {
      const calls: Subject<any[]>[] = [];
      Object.assign(api, {
        listPayments: jasmine.createSpy('listPayments').and.callFake(() => {
          const call = new Subject<any[]>();
          calls.push(call);
          return call;
        }),
      });
      for (let i = 0; i < 4; i++) component.loadPendingPayments(7, { silent: true });
      expect(calls.length).toBe(1);

      calls[0].next([]);
      expect(calls.length).toBe(2);
      calls[1].next([{ id: 1, state: 'pending' }]);
      expect(calls.length).toBe(2);
      expect(component.pendingPayments().length).toBe(1);
    });

    it('si la lectura de pagos se queda colgada, se suelta y se repite', () => {
      jasmine.clock().install();
      try {
        const listPayments = jasmine
          .createSpy('listPayments')
          .and.returnValues(new Subject<any[]>(), of([{ id: 1, state: 'pending' }]));
        Object.assign(api, { listPayments });
        component.loadPendingPayments(7, { silent: true });
        component.loadPendingPayments(7, { silent: true });
        jasmine.clock().tick(14_999);
        expect(listPayments).toHaveBeenCalledTimes(1);
        jasmine.clock().tick(1);
        expect(listPayments).toHaveBeenCalledTimes(2);
        expect(component.pendingPayments().length).toBe(1);
      } finally {
        jasmine.clock().uninstall();
      }
    });

    it('si la lectura de pagos falla, el siguiente aviso vuelve a pedirla', () => {
      const listPayments = jasmine
        .createSpy('listPayments')
        .and.returnValues(throwError(() => 'sin red'), of([{ id: 1, state: 'pending' }]));
      Object.assign(api, { listPayments });
      component.loadPendingPayments(7, { silent: true });
      component.loadPendingPayments(7, { silent: true });
      expect(listPayments).toHaveBeenCalledTimes(2);
      expect(component.pendingPayments().length).toBe(1);
    });
  });

  it('offers prepared delivery only after kitchen marks the item ready, regardless of takeaway', () => {
    for (const isTakeaway of [true, false]) {
      for (const status of ['pending', 'in_preparation', 'ready', 'delivered', 'cancelled', 'expired'] as const) {
        const prepared = item(101, isTakeaway);
        prepared.kitchen_ticket_items![0].status = status;
        // QUI-761 P2-1 (opción B): un vencido se entrega igual que uno listo.
        expect(component.canDeliver(prepared))
          .withContext(`${isTakeaway ? 'takeaway' : 'dine-in'} ${status}`)
          .toBe(status === 'ready' || status === 'expired');
      }
      expect(component.canDeliver({ ...item(101, isTakeaway), kitchen_ticket_items: [] }))
        .withContext('prepared without a ticket')
        .toBeFalse();
    }
  });

  it('explains the delivery state from the latest kitchen row (shared util, same table texts)', () => {
    const prepared = item(101, false);
    const hint = (status: 'pending' | 'in_preparation' | 'ready' | 'cancelled') => {
      prepared.kitchen_ticket_items![0].status = status;
      return component.deliverHint(prepared);
    };
    expect(hint('pending')).toBe('Aún pendiente en cocina. Espera a que el KDS lo marque como listo.');
    expect(hint('in_preparation')).toBe('Aún en preparación en cocina.');
    expect(hint('ready')).toBe('Listo para entregar al cliente.');
    expect(hint('cancelled')).toBe('Fue cancelado en cocina.');
  });

  it('keeps non-kitchen items deliverable but hides delivered or cancelled lines', () => {
    const direct = { ...item(103, true), item_type: 'physical', kitchen_ticket_items: [] };
    expect(component.canDeliver(direct)).toBeTrue();
    expect(component.canDeliver({ ...direct, delivered_at: '2026-09-23T12:05:00Z' })).toBeFalse();
    expect(component.canDeliver({ ...direct, cancelled_at: '2026-09-23T12:05:00Z' })).toBeFalse();
  });

  it('QUI-1366: una cerveza espera a la Barra y ofrece «Entregar» en cuanto la marcan lista, sin recargar', () => {
    const beer = {
      ...item(103, false),
      item_type: 'physical',
      inventory_consumed_at_fire: false,
      kitchen_ticket_items: [{
        id: 9, status: 'pending' as const, kitchen_ticket_id: 60, is_delivery_only: true,
        kitchen_ticket: { id: 60, status: 'pending', daily_number: 3, fired_at: new Date().toISOString(), station_name: 'Barra' },
      }],
    } as TableSessionOrderItem;
    Object.assign(kdsSse, { connect: () => {} });
    Object.assign(api, { listPayments: () => of([]) });
    api.getSession.and.returnValue(new Subject<TableSession>());
    component.session.set(session([beer]));
    expect(component.canDeliver(beer)).toBeFalse();
    expect(component.deliverHint(beer)).toBe('Podrás entregarlo cuando lo marquen listo en Barra.');
    let [line] = component.groupedItems();
    expect(line.phase).toBe('in_kitchen');
    expect(line.item.view.status?.label).toBe('En Barra');
    expect(line.item.action).toBeNull();

    kdsSse.tickets.set([{
      id: 60, order_id: 30, status: 'ready',
      items: [{ id: 9, order_item_id: 103, status: 'ready', is_delivery_only: true }],
    }]);
    TestBed.tick();
    expect(component.canDeliver(beer)).toBeTrue();
    [line] = component.groupedItems();
    expect(line.phase).toBe('to_deliver');
    expect(line.item.action).not.toBeNull();
  });

  it('does not count a reversed delivery as still delivered while retaining its historical fact', () => {
    const reversed = {
      ...item(104, false),
      delivered_at: '2026-09-23T12:05:00Z',
      cancelled_at: '2026-09-23T12:10:00Z',
      cancellation_type: 'after_fire_reused' as const,
      kitchen_ticket_items: [{ id: 204, status: 'delivered' as const, kitchen_ticket_id: 50 }],
    };
    component.session.set(session([reversed]));

    expect(component.isDelivered(reversed)).toBeTrue();
    const [line] = component.groupedItems();
    expect(line.phase).toBe('cancelled');
    expect(line.item.view.status?.label).toBe('Entrega reversada');
    expect(line.item.view.cancelled?.suffix).toBe('reuso');
    expect(line.item.action).toBeNull();
    expect(line.item.remove).toBeNull();
  });

  describe('QUI-1346: grupo, estado y acción de cada producto', () => {
    // Por prueba: en la suite completa pasan minutos entre cargar el archivo y correrla.
    let NOW = 0;
    beforeEach(() => (NOW = Date.now()));
    const kitchenItem = (
      id: number,
      status: 'pending' | 'in_preparation' | 'ready' | 'delivered' | 'cancelled' | 'expired',
      minutesAgo = 5,
    ): TableSessionOrderItem => ({
      ...item(id, false),
      kitchen_ticket_items: [{
        id: id + 100, status, kitchen_ticket_id: 50,
        kitchen_ticket: { id: 50, status, daily_number: 12, fired_at: new Date(NOW - minutesAgo * 60_000 - 1000).toISOString() },
      }],
    });
    const unsent = (id: number): TableSessionOrderItem => ({ ...item(id, false), inventory_consumed_at_fire: false, kitchen_ticket_items: [] });
    const lineOf = (row: TableSessionOrderItem) => {
      component.session.set(session([row]));
      const [line] = component.groupedItems();
      return { phase: line.phase, ...line.item };
    };

    it('ubica cada producto según lo que falta hacer', () => {
      const direct = { ...unsent(1), item_type: 'physical' };
      expect(lineOf(direct).phase).toBe('to_deliver');
      expect(lineOf(kitchenItem(2, 'ready')).phase).toBe('to_deliver');
      expect(lineOf(kitchenItem(3, 'expired')).phase).toBe('to_deliver');
      expect(lineOf(unsent(4)).phase).toBe('to_fire');
      expect(lineOf(kitchenItem(5, 'pending')).phase).toBe('in_kitchen');
      expect(lineOf(kitchenItem(6, 'in_preparation')).phase).toBe('in_kitchen');
      expect(lineOf({ ...kitchenItem(7, 'delivered'), delivered_at: '2026-09-23T12:05:00Z' }).phase).toBe('delivered');
      expect(lineOf({ ...unsent(8), cancelled_at: '2026-09-23T12:05:00Z' }).phase).toBe('cancelled');
    });

    it('lo que cocina canceló pero sigue en la cuenta queda a la vista, sin acción', () => {
      const line = lineOf(kitchenItem(9, 'cancelled'));
      expect(line.phase).toBe('in_kitchen');
      expect(line.view.status?.label).toBe('Cancelado en cocina');
      expect(line.action).toBeNull();
      // Tampoco se anuncia como listo si es un producto que no se prepara; entregarlo sigue la regla de siempre.
      const drink = lineOf({ ...kitchenItem(10, 'cancelled'), item_type: 'physical' });
      expect(drink.phase).toBe('in_kitchen');
      expect(drink.action?.tone).not.toBe('strong');
    });

    it('una sola acción: enviar si falta, entregar en fuerte si está listo, ninguna si KDS aún lo prepara', () => {
      expect(lineOf(unsent(1)).action).toEqual(jasmine.objectContaining({ label: 'Enviar', labelRest: 'a cocina' }));
      expect(lineOf(kitchenItem(2, 'ready')).action).toEqual(jasmine.objectContaining({ label: 'Entregar', tone: 'strong' }));
      expect(lineOf(kitchenItem(3, 'in_preparation')).action).toBeNull();
    });

    it('en preparación «Entregar» queda discreto cuando la regla de siempre lo permite (cocina física)', () => {
      component.session.set(session([kitchenItem(1, 'in_preparation')]));
      spyOn(component, 'canDeliver').and.returnValue(true);
      const row = component.items()[0];
      expect(component.lineAction(row)).toEqual(jasmine.objectContaining({ label: 'Entregar', tone: 'quiet' }));
    });

    it('el número de «Enviar todos» es el del grupo «Sin enviar»', () => {
      component.session.set(session([unsent(1), unsent(2), kitchenItem(3, 'ready')]));
      expect(component.groupedItems().filter((l) => l.phase === 'to_fire').length).toBe(component.pendingCount());
    });

    it('pasa solo a «Listos» cuando cocina lo marca listo', () => {
      // Los efectos corren con la detección de cambios, que también dispara ngOnInit.
      Object.assign(kdsSse, { connect: () => {} });
      Object.assign(api, { listPayments: () => of([]) });
      api.getSession.and.returnValue(new Subject<TableSession>());
      component.session.set(session([kitchenItem(1, 'in_preparation')]));
      kdsSse.tickets.set([{ id: 50, order_id: 30, items: [{ order_item_id: 1, status: 'ready' }] }]);
      TestBed.tick();
      expect(component.groupedItems()[0].phase).toBe('to_deliver');
    });

    it('destaca el tiempo con la regla de Cocina, por plato, y no avisa sin el ticket en vivo', () => {
      const ticket = (minutes: number | null, status = 'in_preparation') => [{
        id: 50, order_id: 30, status, fired_at: new Date(NOW - 20 * 60_000 - 1000).toISOString(),
        items: [
          { order_item_id: 1, status, product: { preparation_time_minutes: minutes } },
          { order_item_id: 2, status, product: { preparation_time_minutes: 1 } },
        ],
      }];
      const row = kitchenItem(1, 'in_preparation', 20);

      expect(lineOf(row).view.status?.late).toBeFalse();
      kdsSse.tickets.set(ticket(30));
      expect(lineOf(row).view.status?.late).toBeFalse();
      kdsSse.tickets.set(ticket(20));
      const late = lineOf(row).view.status;
      expect(late?.late).toBeTrue();
      expect(late?.ticketNumber).toBe(12);
      expect(late?.elapsed).toBe('20 min');
      expect(lineOf(kitchenItem(1, 'ready', 20)).view.status?.late).toBeFalse();
      // Sin tiempo configurado cuenta 10 minutos, como en Cocina.
      kdsSse.tickets.set(ticket(null));
      expect(lineOf(row).view.status?.late).toBeTrue();
    });

    it('conserva adiciones, nota, para llevar y promoción', () => {
      const { view } = lineOf({
        ...unsent(1), quantity: 2, is_takeaway: true, notes: 'Sin cebolla', variant_label: 'Grande', promotion_label: '2x1',
        final_unit_price: 11900, discounted_total_price: 21000, total_before_discount: 30000,
        order_item_options: [{ option_id: 1, group_name: 'Extras', option_name: 'Queso', note: 'doble' }],
      });
      expect(view).toEqual(jasmine.objectContaining({
        lead: '2×', variant: 'Grande', addons: ['Queso · doble'], note: 'Sin cebolla', takeaway: true,
        promotion: '2x1', total: 21000, listTotal: 30000, savings: 9000, unitPrice: 11900,
      }));
    });
  });

  it('resolves the visible waiter name from the session table projection', () => {
    component.session.set({
      ...session([]),
      table: {
        id: 2, name: 'Mesa 2', zone: null, status: 'occupied',
        waiter: { id: 4, first_name: 'Ana', last_name: 'Rojas' },
      },
    });

    expect(component.waiterName()).toBe('Ana Rojas');
  });

  it('leaves the waiter label empty for a QR session without an opener', () => {
    component.session.set({
      ...session([]), opened_by: null,
      table: { id: 2, name: 'Mesa 2', zone: null, status: 'occupied', waiter: null },
    });

    expect(component.waiterName()).toBeNull();
  });

  describe('promo en la cuenta: tachado y ahorro con impuesto', () => {
    // Pinchos 30.000 con INC 8 % incluido, promo 30 %: `final_total_price`
    // trae la BASE (27.777,78); el precio de lista es `total_before_discount`.
    const promoLine = (overrides: Partial<TableSessionOrderItem> = {}): TableSessionOrderItem => ({
      ...item(1, false),
      unit_price: '27777.78',
      total_price: '27777.78',
      final_total_price: 27777.78,
      discount_amount: 8333.33,
      discounted_total_price: 21000,
      total_before_discount: 30000,
      ...overrides,
    });

    it('tacha 30.000, cobra 21.000 y ahorra 9.000 (igual que el detalle de la orden)', () => {
      const line = promoLine();
      expect(component.itemListTotal(line)).toBe(30000);
      expect(Number(line.discounted_total_price)).toBe(21000);
      expect(component.itemSavings(line)).toBe(9000);
    });

    it('sin total_before_discount no tacha la base como si fuera el precio', () => {
      const line = promoLine({ total_before_discount: undefined });
      expect(component.itemListTotal(line)).toBeNull();
      expect(component.itemSavings(line)).toBeNull();
    });

    it('línea sin descuento: ni tachado ni ahorro', () => {
      expect(component.itemListTotal(item(1, false))).toBeNull();
      expect(component.itemSavings(item(1, false))).toBeNull();
    });

    it('entrega al selector las líneas vivas con su total de lista', () => {
      component.session.set(
        session([
          promoLine(),
          { ...item(2, false), final_total_price: 10800 },
          { ...item(3, false), cancelled_at: '2026-09-23T12:05:00Z' },
        ]),
      );
      expect(component.accountLines()).toEqual([
        { product_id: 1, list_total: 30000, has_discount: true },
        { product_id: 2, list_total: 10800, has_discount: false },
      ]);
    });
  });

  describe('informal notes (QUI-898)', () => {
    it('saves trimmed text via updateInformalNotes and updates the session', () => {
      component.session.set(session([]));
      const updated = { ...session([]), informal_notes: 'Botella $50.000' };
      api.updateInformalNotes.and.returnValue(of(updated));

      component.informalNotesDraft.set('  Botella $50.000  ');
      expect(component.informalNotesDirty()).toBeTrue();
      component.saveInformalNotes();

      // QUI-1032 — viaja la versión leída (0 = nunca guardada).
      expect(api.updateInformalNotes).toHaveBeenCalledOnceWith(7, 'Botella $50.000', 0);
      expect(component.session()).toEqual(updated);
      expect(component.informalNotesDraft()).toBeNull();
      expect(component.informalNotesDirty()).toBeFalse();
      expect(toast.success).toHaveBeenCalled();
    });

    // QUI-1033 — vaciar una nota con contenido pide confirmación.
    it('asks for confirmation before clearing a note that had content', async () => {
      component.session.set({ ...session([]), informal_notes: 'vaso extra' });
      dialog.confirm.and.resolveTo(false);
      component.informalNotesDraft.set('   ');
      component.saveInformalNotes();
      await Promise.resolve();
      expect(dialog.confirm).toHaveBeenCalled();
      expect(api.updateInformalNotes).not.toHaveBeenCalled();
    });

    it('clears the note when the confirmation is accepted', async () => {
      component.session.set({ ...session([]), informal_notes: 'vaso extra' });
      api.updateInformalNotes.and.returnValue(of({ ...session([]), informal_notes: null }));
      dialog.confirm.and.resolveTo(true);
      component.informalNotesDraft.set('');
      component.saveInformalNotes();
      await Promise.resolve();
      expect(api.updateInformalNotes).toHaveBeenCalledWith(7, null, 0);
    });

    it('does not ask when there was no previous note', () => {
      component.session.set(session([]));
      component.informalNotesDraft.set('');
      component.saveInformalNotes();
      expect(dialog.confirm).not.toHaveBeenCalled();
    });

    it('does not call the service when nothing changed', () => {
      component.session.set({ ...session([]), informal_notes: 'igual' });
      component.saveInformalNotes();
      expect(api.updateInformalNotes).not.toHaveBeenCalled();
    });

    it('is not editable when the session is closed', () => {
      component.session.set({ ...session([]), closed_at: '2026-09-23T12:10:00Z' });
      component.informalNotesDraft.set('algo');
      component.saveInformalNotes();
      expect(api.updateInformalNotes).not.toHaveBeenCalled();
    });

    describe('conflicto entre meseros (QUI-1032)', () => {
      const conflict = (notes: string | null | undefined = 'Nota de A', version: number | null = 1) =>
        new InformalNotesConflictError('Otro mesero guardó las notas de esta mesa.', notes, version);

      /** B tenía la versión 0 en pantalla, escribió su borrador y A guardó antes. */
      const crashIntoConflict = (err = conflict()) => {
        component.session.set({ ...session([]), informal_notes: null, informal_notes_version: 0 });
        api.updateInformalNotes.and.returnValue(throwError(() => err));
        api.getSession.and.returnValue(
          of({ ...session([]), informal_notes: 'Nota de A', informal_notes_version: 1 }),
        );
        component.informalNotesDraft.set('Nota de B');
        component.saveInformalNotes();
      };

      it('manda la versión que el mesero tiene en pantalla', () => {
        component.session.set({ ...session([]), informal_notes: 'x', informal_notes_version: 4 });
        api.updateInformalNotes.and.returnValue(of({ ...session([]), informal_notes: 'y', informal_notes_version: 5 }));
        component.informalNotesDraft.set('y');
        component.saveInformalNotes();
        expect(api.updateInformalNotes).toHaveBeenCalledOnceWith(7, 'y', 4);
      });

      it('en el 409 muestra la nota del servidor sin perder el borrador', () => {
        crashIntoConflict();

        expect(component.informalNotesConflict()).toBeTrue();
        expect(component.informalNotesServerText()).toBe('Nota de A');
        expect(component.informalNotesText()).toBe('Nota de B');
        expect(component.session()?.informal_notes_version).toBe(1);
        expect(toast.warning).toHaveBeenCalled();
        expect(toast.error).not.toHaveBeenCalled();
      });

      it('un 409 con la nota y la versión vigentes no recarga la sesión', () => {
        crashIntoConflict(conflict('Nota de A', 1));

        expect(api.getSession).not.toHaveBeenCalled();
        expect(component.informalNotesServerText()).toBe('Nota de A');
        expect(component.session()?.informal_notes_version).toBe(1);
      });

      it('un 409 sin details sí recarga la sesión', () => {
        crashIntoConflict(conflict(undefined, null));

        expect(api.getSession).toHaveBeenCalledOnceWith(7);
      });

      it('usa la nota del 409 aunque la recarga aún no haya llegado', () => {
        component.session.set({ ...session([]), informal_notes: null, informal_notes_version: 0 });
        api.updateInformalNotes.and.returnValue(throwError(() => conflict('Nota de A', 3)));
        api.getSession.and.returnValue(new Subject<TableSession>());
        component.informalNotesDraft.set('Nota de B');
        component.saveInformalNotes();

        expect(component.informalNotesServerText()).toBe('Nota de A');
        expect(component.session()?.informal_notes_version).toBe(3);
      });

      it('sin details en el 409 toma la nota de la sesión recargada', () => {
        crashIntoConflict(conflict(undefined, null));
        expect(component.informalNotesServerText()).toBe('Nota de A');
        expect(component.session()?.informal_notes_version).toBe(1);
      });

      it('no deja guardar hasta que el mesero resuelva el conflicto', () => {
        crashIntoConflict();
        api.updateInformalNotes.calls.reset();
        expect(component.informalNotesDirty()).toBeTrue();
        expect(component.canSaveInformalNotes()).toBeFalse();

        component.saveInformalNotes();

        expect(api.updateInformalNotes).not.toHaveBeenCalled();
      });

      it('«Usar la nota actual» descarta el borrador y no deja nada por guardar', () => {
        crashIntoConflict();

        component.useServerInformalNotes();

        expect(component.informalNotesConflict()).toBeFalse();
        expect(component.informalNotesDraft()).toBeNull();
        expect(component.informalNotesText()).toBe('Nota de A');
        expect(component.canSaveInformalNotes()).toBeFalse();
      });

      it('«Combinar» junta ambas notas, editable, y guarda contra la versión nueva', () => {
        crashIntoConflict();

        component.mergeInformalNotes();

        expect(component.informalNotesConflict()).toBeFalse();
        expect(component.informalNotesText()).toBe('Nota de A\nNota de B');
        expect(component.canSaveInformalNotes()).toBeTrue();

        api.updateInformalNotes.calls.reset();
        api.updateInformalNotes.and.returnValue(
          of({ ...session([]), informal_notes: 'Nota de A\nNota de B', informal_notes_version: 2 }),
        );
        component.saveInformalNotes();

        expect(api.updateInformalNotes).toHaveBeenCalledOnceWith(7, 'Nota de A\nNota de B', 1);
        expect(component.informalNotesDraft()).toBeNull();
      });

      it('«Combinar» no duplica si el borrador ya contiene la nota del servidor', () => {
        crashIntoConflict();
        component.informalNotesDraft.set('Nota de A y una botella');

        component.mergeInformalNotes();

        expect(component.informalNotesText()).toBe('Nota de A y una botella');
      });

      it('un GET viejo que llega tarde no retrocede la nota ni la versión', () => {
        component.session.set({ ...session([]), informal_notes: 'Nota v2', informal_notes_version: 2 });
        const slowGet = new Subject<TableSession>();
        api.getSession.and.returnValue(slowGet);
        component.loadSession(7, { silent: true });

        slowGet.next({
          ...session([]),
          guest_count: 5,
          informal_notes: 'Nota v1',
          informal_notes_version: 1,
        });

        expect(component.session()?.informal_notes).toBe('Nota v2');
        expect(component.session()?.informal_notes_version).toBe(2);
        // El resto del snapshot sí se aplica.
        expect(component.session()?.guest_count).toBe(5);
      });

      it('un GET con versión igual o mayor sí actualiza la nota', () => {
        component.session.set({ ...session([]), informal_notes: 'Nota v2', informal_notes_version: 2 });
        api.getSession.and.returnValue(
          of({ ...session([]), informal_notes: 'Nota v3', informal_notes_version: 3 }),
        );
        component.loadSession(7, { silent: true });

        expect(component.session()?.informal_notes).toBe('Nota v3');
        expect(component.session()?.informal_notes_version).toBe(3);
      });

      it('una respuesta de otra acción con versión vieja tampoco retrocede la nota', () => {
        component.session.set({ ...session([]), informal_notes: 'Nota v2', informal_notes_version: 2 });
        api.addItems.and.returnValue(
          of({ ...session([]), informal_notes: 'Nota v1', informal_notes_version: 1 }),
        );
        component.onAddItems([{ product_id: 1, quantity: 1 } as TableSessionAddItem]);

        expect(component.session()?.informal_notes).toBe('Nota v2');
        expect(component.session()?.informal_notes_version).toBe(2);
      });

      describe('versión base del borrador', () => {
        const type = (value: string) =>
          component.onInformalNotesInput({ target: { value } } as unknown as Event);

        it('fija la base con la primera modificación y no la mueve al seguir escribiendo', () => {
          component.session.set({ ...session([]), informal_notes: 'Nota de A', informal_notes_version: 1 });
          type('Nota de A +');
          component.session.update((s) => (s ? { ...s, informal_notes_version: 4 } : s));
          type('Nota de A + botella');

          expect(component.informalNotesBaseVersion()).toBe(1);
        });

        it('un refresco con versión nueva mientras hay borrador no la usa: guarda con la base y recibe 409', () => {
          component.session.set({ ...session([]), informal_notes: 'Nota de A', informal_notes_version: 1 });
          type('Nota de A y de B');

          // Otro mesero guardó (v2) y llega un refresco por agregar un ítem/SSE.
          api.getSession.and.returnValue(
            of({ ...session([]), informal_notes: 'Nota de C', informal_notes_version: 2 }),
          );
          component.loadSession(7, { silent: true });
          expect(component.session()?.informal_notes_version).toBe(2);

          api.updateInformalNotes.and.returnValue(throwError(() => conflict('Nota de C', 2)));
          component.saveInformalNotes();

          expect(api.updateInformalNotes).toHaveBeenCalledOnceWith(7, 'Nota de A y de B', 1);
          expect(component.informalNotesConflict()).toBeTrue();
          expect(component.informalNotesText()).toBe('Nota de A y de B');
        });

        it('tras «Combinar» guarda con la versión del servidor', () => {
          component.session.set({ ...session([]), informal_notes: null, informal_notes_version: 0 });
          type('Nota de B');
          api.updateInformalNotes.and.returnValue(throwError(() => conflict('Nota de A', 3)));
          component.saveInformalNotes();

          component.mergeInformalNotes();
          expect(component.informalNotesBaseVersion()).toBe(3);

          api.updateInformalNotes.calls.reset();
          api.updateInformalNotes.and.returnValue(
            of({ ...session([]), informal_notes: 'Nota de A\nNota de B', informal_notes_version: 4 }),
          );
          component.saveInformalNotes();

          expect(api.updateInformalNotes).toHaveBeenCalledOnceWith(7, 'Nota de A\nNota de B', 3);
        });

        it('se limpia al guardar con éxito', () => {
          component.session.set({ ...session([]), informal_notes: null, informal_notes_version: 0 });
          type('Nota de B');
          api.updateInformalNotes.and.returnValue(
            of({ ...session([]), informal_notes: 'Nota de B', informal_notes_version: 1 }),
          );
          component.saveInformalNotes();

          expect(component.informalNotesBaseVersion()).toBeNull();
        });

        it('se limpia al descartar el borrador con «Usar la nota actual»', () => {
          component.session.set({ ...session([]), informal_notes: null, informal_notes_version: 0 });
          type('Nota de B');
          api.updateInformalNotes.and.returnValue(throwError(() => conflict('Nota de A', 1)));
          component.saveInformalNotes();

          component.useServerInformalNotes();

          expect(component.informalNotesBaseVersion()).toBeNull();
        });

        it('sin borrador guarda con la versión vigente', () => {
          component.session.set({ ...session([]), informal_notes: 'x', informal_notes_version: 6 });
          api.updateInformalNotes.and.returnValue(of({ ...session([]), informal_notes: 'y', informal_notes_version: 7 }));
          component.informalNotesDraft.set('y');
          component.saveInformalNotes();

          expect(api.updateInformalNotes).toHaveBeenCalledOnceWith(7, 'y', 6);
        });
      });

      it('un error que no es conflicto no recarga la sesión ni bloquea el guardado', () => {
        component.session.set({ ...session([]), informal_notes: null, informal_notes_version: 0 });
        api.updateInformalNotes.and.returnValue(throwError(() => 'Sin conexión'));
        component.informalNotesDraft.set('Nota de B');

        component.saveInformalNotes();

        expect(toast.error).toHaveBeenCalledOnceWith('Sin conexión');
        expect(api.getSession).not.toHaveBeenCalled();
        expect(component.informalNotesConflict()).toBeFalse();
        expect(component.informalNotesText()).toBe('Nota de B');
        expect(component.canSaveInformalNotes()).toBeTrue();
      });
    });
  });

  describe('openEditItemNote', () => {
    it('prompts the waiter and updates item notes via tablesService.updateItemNotes', async () => {
      const itm = item(101, false);
      component.session.set(session([itm]));
      dialog.prompt.and.returnValue(Promise.resolve('Sin sal y bien cocido'));
      const updatedSession = session([{ ...itm, notes: 'Sin sal y bien cocido' }]);
      api.updateItemNotes.and.returnValue(of(updatedSession));

      component.openEditItemNote(itm);
      // Wait for promise resolution
      await Promise.resolve();

      expect(dialog.prompt).toHaveBeenCalledOnceWith(jasmine.objectContaining({
        title: 'Agregar nota al plato',
        defaultValue: '',
      }));
      expect(api.updateItemNotes).toHaveBeenCalledOnceWith(7, 101, 'Sin sal y bien cocido');
      expect(component.updatingNoteItemId()).toBeNull();
      expect(toast.success).toHaveBeenCalledWith('Nota actualizada');
      expect(component.session()).toEqual(updatedSession);
    });

    it('clears the note when prompt input is empty or whitespace', async () => {
      const itm = { ...item(101, false), notes: 'Nota previa' };
      component.session.set(session([itm]));
      dialog.prompt.and.returnValue(Promise.resolve('   '));
      const updatedSession = session([{ ...itm, notes: null }]);
      api.updateItemNotes.and.returnValue(of(updatedSession));

      component.openEditItemNote(itm);
      await Promise.resolve();

      expect(dialog.prompt).toHaveBeenCalledOnceWith(jasmine.objectContaining({
        title: 'Editar nota del plato',
        defaultValue: 'Nota previa',
      }));
      expect(api.updateItemNotes).toHaveBeenCalledOnceWith(7, 101, null);
      expect(toast.success).toHaveBeenCalledWith('Nota eliminada');
    });

    it('does not call updateItemNotes if prompt is cancelled or note unchanged', async () => {
      const itm = { ...item(101, false), notes: 'Misma nota' };
      component.session.set(session([itm]));

      // Cancelled prompt
      dialog.prompt.and.returnValue(Promise.resolve(undefined));
      component.openEditItemNote(itm);
      await Promise.resolve();
      expect(api.updateItemNotes).not.toHaveBeenCalled();

      // Unchanged note
      dialog.prompt.and.returnValue(Promise.resolve('  Misma nota  '));
      component.openEditItemNote(itm);
      await Promise.resolve();
      expect(api.updateItemNotes).not.toHaveBeenCalled();
    });
  });

  it('QUI-1458: lo que va a producción no muestra «Entregando…»; lo demás sí', () => {
    settings.set({ restaurant: { auto_delivery: true } });
    toast.show = jasmine.createSpy('show').and.returnValue('aviso');
    const line = (id: number, fulfillment_destination: string) =>
      ({ id, item_type: 'physical', fulfillment_destination, cancelled_at: null }) as TableSessionOrderItem;
    component.session.set(session([]));
    api.addItems.and.returnValue(of(session([line(1, 'stock'), line(2, 'production')])));
    component.onAddItems([{ product_id: 1, quantity: 1 } as TableSessionAddItem]);
    expect([...component['autoDelivery'].waiting()]).toEqual([1]);
  });

  /**
   * Sin sobreventa — `INV_STOCK_INSUFFICIENT_LINES` / `INV_STOCK_002`.
   *
   * `TablesService.handleError` (no editable desde este componente) colapsa
   * HOY todo error a un string plano ya redactado en español por el backend,
   * así que `onAddItems`/`onPay` sólo necesitan seguir mostrándolo tal cual
   * — cero regresión. `describeAddOrPayError` además sabe listar cada
   * faltante si algún día `err` llega como objeto con `details` estructurado
   * (el mismo contrato que `pos-payment.service.ts` ya preserva), así que esa
   * rama forward-compatible también se prueba aquí.
   */
  describe('stock shortage errors (addItems/fire/pay)', () => {
    it('onAddItems muestra el string ya redactado por TablesService.handleError', () => {
      component.session.set(session([]));
      // TablesService.handleError siempre re-lanza un string (ver
      // tables.service.ts): se simula con un observable que emite error.
      const error$ = new Subject<TableSession>();
      api.addItems.and.returnValue(error$.asObservable());

      component.onAddItems([{ product_id: 1, quantity: 1 } as TableSessionAddItem]);
      error$.error('Sin stock suficiente: MODELO (pedido 1, disponible 0). Quítalo de la orden o desactiva «Maneja inventario» en el producto.');

      expect(toast.error).toHaveBeenCalledOnceWith(
        'Sin stock suficiente: MODELO (pedido 1, disponible 0). Quítalo de la orden o desactiva «Maneja inventario» en el producto.',
      );
      expect(component.isAddingItems()).toBeFalse();
    });

    it('onAddItems lista los faltantes cuando el error llega estructurado (forward-compatible)', () => {
      component.session.set(session([]));
      const error$ = new Subject<TableSession>();
      api.addItems.and.returnValue(error$.asObservable());

      component.onAddItems([{ product_id: 1, quantity: 1 } as TableSessionAddItem]);
      error$.error({
        message: 'fallback',
        details: {
          items: [
            {
              product_id: 501,
              product_variant_id: null,
              product_name: 'MODELO',
              kind: 'product',
              requested: 1,
              available: 0,
            },
          ],
        },
      });

      expect(toast.error).toHaveBeenCalledOnceWith(
        'MODELO — pedido 1, disponible 0 Quítalo de la orden o desactiva «Maneja inventario» en el producto.',
      );
    });

    it('onPay muestra el string ya redactado por TablesService.handleError', () => {
      component.session.set(session([]));
      const error$ = new Subject<TableSession>();
      api.payTableSession.and.returnValue(error$.asObservable());
      api.getSession.and.returnValue(of(session([])));

      component.onPay({ store_payment_method_id: 3 } as TablePaymentSubmit);
      error$.error('No se puede entregar: no hay stock suficiente para uno o más productos.');

      expect(toast.error).toHaveBeenCalledOnceWith(
        'No se puede entregar: no hay stock suficiente para uno o más productos.',
      );
      expect(component.isPaying()).toBeFalse();
    });

    it('onKitchenMutationError lista los faltantes cuando details.items llega estructurado', () => {
      (component as any).onKitchenMutationError({
        code: 'INV_STOCK_INSUFFICIENT_LINES',
        message: 'fallback',
        details: {
          items: [
            {
              product_id: 88,
              product_variant_id: null,
              product_name: 'Limón',
              kind: 'ingredient',
              requested: 3,
              available: 1,
              used_by: ['Mojito'],
            },
          ],
        },
      });

      expect(toast.error).toHaveBeenCalledOnceWith(
        'Limón (insumo, usado en Mojito) — requerido 3, disponible 1 Quítalo de la orden o desactiva «Maneja inventario» en el producto.',
      );
    });

    it('onKitchenMutationError mantiene el string plano de siempre (sin cambios)', () => {
      (component as any).onKitchenMutationError('Error de red');

      expect(toast.error).toHaveBeenCalledOnceWith('Error de red');
    });
  });
  describe('QUI-1210: quitar solo lo no enviado, no entregado ni cobrado', () => {
    const FIRED = 'Ya se envió a cocina / ya se entregó: cancélalo desde el detalle de la orden';
    const CHARGED = 'Ya está cobrado: reembólsalo desde el detalle de la orden';
    const unfired = { ...item(1, false), inventory_consumed_at_fire: false, kitchen_ticket_items: [] };

    it('un plato sin enviar se puede quitar', () => {
      component.session.set(session([unfired]));
      expect(component.canRemoveItem(unfired)).toBeTrue();
      expect(component.removeDisabledReason(unfired)).toBeNull();
    });

    it('un plato enviado a cocina (pendiente, en preparación o listo) no se puede quitar y avisa', () => {
      for (const status of ['pending', 'in_preparation', 'ready']) {
        const fired = { ...unfired, kitchen_ticket_items: [{ id: 5, status, kitchen_ticket_id: 50 }] } as TableSessionOrderItem;
        component.session.set(session([fired]));
        expect(component.canRemoveItem(fired)).withContext(status).toBeFalse();
        expect(component.removeDisabledReason(fired)).withContext(status).toBe(FIRED);
      }
    });

    it('QUI-1278: un producto «Por entregar» aún sin entregar sí se puede quitar', () => {
      for (const status of ['pending', 'ready']) {
        const pendingDelivery = {
          ...unfired,
          kitchen_ticket_items: [{ id: 6, status, kitchen_ticket_id: 60, is_delivery_only: true }],
        } as TableSessionOrderItem;
        component.session.set(session([pendingDelivery]));
        expect(component.canRemoveItem(pendingDelivery)).withContext(status).toBeTrue();
        expect(component.removeDisabledReason(pendingDelivery)).withContext(status).toBeNull();
      }
    });

    it('QUI-1278: un producto «Por entregar» ya entregado o consumido al envío no se quita', () => {
      const delivered = {
        ...unfired,
        delivered_at: '2026-09-23T12:30:00Z',
        kitchen_ticket_items: [{ id: 6, status: 'delivered', kitchen_ticket_id: 60, is_delivery_only: true }],
      } as TableSessionOrderItem;
      component.session.set(session([delivered]));
      expect(component.canRemoveItem(delivered)).toBeFalse();
      expect(component.removeDisabledReason(delivered)).toBe(FIRED);

      const consumed = {
        ...unfired,
        inventory_consumed_at_fire: true,
        kitchen_ticket_items: [{ id: 7, status: 'ready', kitchen_ticket_id: 61, is_delivery_only: true }],
      } as TableSessionOrderItem;
      component.session.set(session([consumed]));
      expect(component.canRemoveItem(consumed)).toBeFalse();
      expect(component.removeDisabledReason(consumed)).toBe(FIRED);
    });

    it('un plato entregado no se puede quitar y avisa', () => {
      const delivered = { ...unfired, delivered_at: '2026-09-23T12:30:00Z' };
      component.session.set(session([delivered]));
      expect(component.canRemoveItem(delivered)).toBeFalse();
      expect(component.removeDisabledReason(delivered)).toBe(FIRED);
    });

    it('con un pago liquidado no se ofrece quitar nada y se muestra un solo aviso de cobrado', () => {
      const base = session([unfired]);
      component.session.set({ ...base, order: { ...base.order!, has_settled_payment: true } });
      expect(component.isAccountCharged()).toBeTrue();
      expect(component.canRemoveItem(unfired)).toBeFalse();
      expect(component.removeDisabledReason(unfired)).toBeNull();
      expect(component.chargedLineText).toBe(CHARGED);
    });

    it('QUI-1440: con abono y saldo, lo entregado se cancela según el permiso; lo demás dice dónde', () => {
      const delivered = { ...unfired, delivered_at: '2026-09-23T12:30:00Z' };
      const base = session([delivered]);
      component.session.set({
        ...base,
        order: { ...base.order!, has_settled_payment: true, delivered_cancel: 'available' },
      });
      expect(component.lineRemove(delivered)?.disabledReason).toBe('Ya se entregó: lo cancela un encargado');
      expect(component.removeDisabledReason(unfired)).toBe(component.partlyPaidLineText);
      component.onRemoveItem(delivered);
      expect(component.deliveredCancellation()).toBeNull();

      permissions.set(['store:orders:order_flow:cancel_delivered']);
      expect(component.lineRemove(delivered)?.disabledReason).toBeUndefined();
      component.onRemoveItem(delivered);
      expect(component.deliveredCancellation()?.itemId).toBe(delivered.id);
      component.deliveredCancellation.set(null);
    });

    it('QUI-1440: con factura emitida, lo entregado no se cancela y dice que va con nota crédito', () => {
      const delivered = { ...unfired, delivered_at: '2026-09-23T12:30:00Z' };
      const base = session([delivered]);
      permissions.set(['store:orders:order_flow:cancel_delivered']);
      component.session.set({ ...base, order: { ...base.order!, delivered_cancel: 'invoiced' } });
      expect(component.removeDisabledReason(delivered)).toBe(component.invoicedLineText);
      component.onRemoveItem(delivered);
      expect(component.deliveredCancellation()).toBeNull();
    });

    it('con la sesión pagada también cuenta como cobrada', () => {
      component.session.set({ ...session([unfired]), paid_at: '2026-09-23T13:00:00Z' });
      expect(component.canRemoveItem(unfired)).toBeFalse();
      expect(component.isAccountCharged()).toBeTrue();
    });
  });

  describe('QUI-1344: «Enviar todos a cocina» envía directo', () => {
    const pending = (id: number, extra: Partial<TableSessionOrderItem> = {}): TableSessionOrderItem => ({
      ...item(id, false), inventory_consumed_at_fire: false, kitchen_ticket_items: [], ...extra,
    });
    const fireResult = { kitchen_ticket_id: 51, order_id: 30, cogs_total: 0 };
    const preview = (items: Partial<FirePreviewItem>[] = []): FirePreview => ({
      order_id: 30, items: items as FirePreviewItem[], skipped_item_ids: [],
    });

    beforeEach(() => kitchen.previewFire.and.returnValue(of(preview())));

    it('un toque envía solo lo pendiente, sin ventana, con el mismo cuerpo que confirmar sin cambios', () => {
      component.session.set(session([
        pending(1, { notes: 'Sin cebolla' }), pending(2), pending(3),
        item(4, false),
        pending(5, { cancelled_at: '2026-12-22T10:00:00Z' }),
        pending(6, { item_type: 'physical' }),
      ]));
      kitchen.fireOrderItems.and.returnValue(of(fireResult));
      api.getSession.and.returnValue(new Subject<TableSession>());

      expect(component.pendingCount()).toBe(3);
      component.fireAllPending();

      expect(kitchen.fireOrderItems).toHaveBeenCalledOnceWith({ order_id: 30, order_item_ids: [1, 2, 3] });
      expect(component.kitchenConfirmOpen()).toBeFalse();
      expect(toast.success).toHaveBeenCalled();
      expect(toast.warning).not.toHaveBeenCalled();
    });

    for (const [local, server, sends] of [[false, true, true], [true, false, false], [true, undefined, true]] as const) {
      it(`QUI-1484: al agregar manda el servidor (equipo ${local}, servidor ${server})`, () => {
        settings.set({ restaurant: { tables_auto_fire_on_add: local } });
        component.session.set(session([]));
        api.addItems.and.returnValue(of({ ...session([pending(1)]), auto_fire_on_add: server }));
        api.getSession.and.returnValue(new Subject<TableSession>());
        kitchen.fireOrderItems.and.returnValue(of(fireResult));

        component.onAddItems([{ product_id: 1, quantity: 1 } as TableSessionAddItem]);

        expect(kitchen.fireOrderItems).toHaveBeenCalledTimes(sends ? 1 : 0);
      });
    }

    it('avisa qué plato va sin receta y cuál tiene una receta sin ingredientes, y los envía igual', () => {
      component.session.set(session([pending(1), pending(2), pending(3)]));
      kitchen.previewFire.and.returnValue(of(preview([
        { order_item_id: 1, product_name: 'Bandeja', has_active_recipe: true, components: [{} as never] },
        { order_item_id: 2, product_name: 'Torta', has_active_recipe: false, components: [] },
        { order_item_id: 3, product_name: 'Sopa', has_active_recipe: true, components: [] },
      ])));
      kitchen.fireOrderItems.and.returnValue(of({ ...fireResult, fired_item_ids: [1, 2, 3] }));
      api.getSession.and.returnValue(new Subject<TableSession>());

      component.fireAllPending();

      expect(kitchen.fireOrderItems).toHaveBeenCalledOnceWith({ order_id: 30, order_item_ids: [1, 2, 3] });
      expect(component.kitchenConfirmOpen()).toBeFalse();
      const warnings = toast.warning.calls.allArgs().map(([message]) => message);
      expect(warnings).toEqual([
        'Sin receta activa, no se descontaron ingredientes: Torta.',
        'La receta no arroja ingredientes y no se descontó nada; revisa su rendimiento y su merma: Sopa.',
      ]);
    });

    it('mientras consulta las recetas queda bloqueado, y salir de la pantalla no pierde el envío', () => {
      component.session.set(session([pending(1)]));
      const check = new Subject<FirePreview>();
      kitchen.previewFire.and.returnValue(check);
      kitchen.fireOrderItems.and.returnValue(of(fireResult));
      api.getSession.and.returnValue(new Subject<TableSession>());

      component.fireAllPending();
      component.fireAllPending();
      expect(component.isFiring()).toBeTrue();
      expect(kitchen.previewFire).toHaveBeenCalledTimes(1);
      expect(kitchen.fireOrderItems).not.toHaveBeenCalled();

      TestBed.resetTestingModule(); // destruye la pantalla
      check.next(preview());
      expect(kitchen.fireOrderItems).toHaveBeenCalledTimes(1);
    });

    it('si falla la consulta de recetas no envía nada y avisa el motivo', () => {
      component.session.set(session([pending(1)]));
      kitchen.previewFire.and.returnValue(throwError(() => 'Sin conexión'));

      component.fireAllPending();

      expect(kitchen.fireOrderItems).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalledWith('Sin conexión');
      expect(component.isFiring()).toBeFalse();
      expect(component.pendingCount()).toBe(1);
    });

    it('solo marca como enviados los platos que cocina recibió', () => {
      component.session.set(session([pending(1), pending(2)]));
      kitchen.fireOrderItems.and.returnValue(of({ ...fireResult, fired_item_ids: [1] }));
      api.getSession.and.returnValue(new Subject<TableSession>());

      component.fireAllPending();

      expect(component.pendingCount()).toBe(1);
    });

    it('un doble toque no envía dos veces, ni mientras envía ni antes de que recargue la cuenta', () => {
      component.session.set(session([pending(1), pending(2)]));
      const response = new Subject<typeof fireResult>();
      kitchen.fireOrderItems.and.returnValue(response);
      api.getSession.and.returnValue(new Subject<TableSession>());

      component.fireAllPending();
      component.fireAllPending();
      expect(component.isFiring()).toBeTrue();
      response.next(fireResult);
      expect(component.isFiring()).toBeFalse();
      component.fireAllPending();

      expect(kitchen.fireOrderItems).toHaveBeenCalledTimes(1);
      expect(component.pendingCount()).toBe(0);
    });

    it('si cocina rechaza el envío avisa el motivo y los platos siguen pendientes', () => {
      component.session.set(session([pending(1), pending(2)]));
      kitchen.fireOrderItems.and.returnValue(throwError(() => 'No hay insumos para Plato 2'));

      component.fireAllPending();

      expect(toast.error).toHaveBeenCalledWith('No hay insumos para Plato 2');
      expect(component.isFiring()).toBeFalse();
      expect(component.pendingCount()).toBe(2);
    });

    it('no envía nada en una mesa cerrada ni sin pendientes', () => {
      component.session.set({ ...session([pending(1)]), closed_at: '2026-12-22T10:00:00Z' });
      component.fireAllPending();
      component.session.set(session([item(1, false)]));
      component.fireAllPending();
      expect(kitchen.fireOrderItems).not.toHaveBeenCalled();
    });

    it('el botón de cada plato sigue abriendo la ventana para quitar ingredientes', () => {
      const target = pending(1);
      component.session.set(session([target, pending(2)]));
      kitchen.previewFire.and.returnValue(new Subject());
      component.fireItem(target);
      expect(kitchen.previewFire).toHaveBeenCalledOnceWith({ order_id: 30, order_item_ids: [1] });
      expect(component.kitchenConfirmOpen()).toBeTrue();
      expect(kitchen.fireOrderItems).not.toHaveBeenCalled();
    });
  });

  describe('QUI-1345: ventana de la nota de la mesa', () => {
    const write = (value: string) =>
      component.onInformalNotesInput({ target: { value } } as unknown as Event);

    beforeEach(() => {
      component.session.set({ ...session([]), informal_notes: 'Torta', informal_notes_version: 1 });
      component.isInformalNotesOpen.set(true);
    });

    it('sin cambios cierra sin preguntar', () => {
      expect(component.canCloseInformalNotes()).toBeTrue();
      expect(dialog.confirm).not.toHaveBeenCalled();
    });

    it('con texto sin guardar pregunta: «Seguir editando» conserva el texto y «Descartar» lo suelta', async () => {
      write('Torta y velas');
      dialog.confirm.and.resolveTo(false);
      expect(await component.canCloseInformalNotes()).toBeFalse();
      expect(component.informalNotesText()).toBe('Torta y velas');

      dialog.confirm.and.resolveTo(true);
      expect(await component.canCloseInformalNotes()).toBeTrue();
      expect(component.informalNotesText()).toBe('Torta');
      expect(component.informalNotesBaseVersion()).toBeNull();
    });

    it('al guardar se cierra; si otro mesero la cambió queda abierta con el conflicto', () => {
      write('Torta y velas');
      api.updateInformalNotes.and.returnValue(throwError(() => new InformalNotesConflictError('Cambió', 'Otra', 2)));
      component.saveInformalNotes();
      expect(component.isInformalNotesOpen()).toBeTrue();
      expect(component.informalNotesConflict()).toBeTrue();

      component.mergeInformalNotes();
      api.updateInformalNotes.and.returnValue(of({ ...session([]), informal_notes: 'Otra', informal_notes_version: 3 }));
      component.saveInformalNotes();
      expect(component.isInformalNotesOpen()).toBeFalse();
    });

    it('mientras guarda no se cierra', () => {
      write('x');
      api.updateInformalNotes.and.returnValue(new Subject<TableSession>());
      component.saveInformalNotes();
      expect(component.canCloseInformalNotes()).toBeFalse();
    });
  });

  describe('split states', () => {
    const splitResult = (count: number) => ({
      source_order_id: 30, split_group_id: 5, source_version: 'v', currency: 'COP',
      accounts: Array.from({ length: count }, (_, i) => ({ id: i + 1 })),
      retained_account: null, kitchen_fire: null,
    }) as any;
    const labels = () => component.secondaryActions().map((a) => a.label);

    it('T138: «Opciones» conserva cliente, estado e historial, y lo apagado con su motivo', () => {
      settings.set({ restaurant: { enable_table_checkout: true } });
      component.session.set(session([]));
      expect(labels()).toEqual([
        'Cobrar', 'Dividir cuenta', 'Cambiar de mesa', 'Asignar cliente', 'Cambiar estado de mesa',
        'Historial de estados', 'Cerrar mesa',
      ]);
      expect(component.secondaryActions()[0].disabledReason).toBe('La cuenta no tiene productos');
      component.onSecondaryAction('history');
      expect(component.isQuickStatusOpen()).toBeTrue();
    });

    beforeEach(() => component.session.set(session([item(1, false)])));

    it('without table checkout never offers Dividir cuenta nor Cobrar, and reports the split for the info strip', () => {
      settings.set({ restaurant: { enable_table_checkout: false } });
      component.onFinancialSplitLoaded(splitResult(3));
      expect(component.checkoutEnabled()).toBeFalse();
      expect(labels()).not.toContain('Dividir cuenta');
      expect(labels()).not.toContain('Ver cuentas');
      expect(labels()).not.toContain('Cobrar');
      expect(labels()).not.toContain('Cobrar cuentas');
      expect(component.hasFinancialSplit()).toBeTrue();
      expect(component.financialSplitAccountCount()).toBe(3);
    });

    it('with table checkout and split renames the actions to Cobrar cuentas / Ver cuentas', () => {
      settings.set({ restaurant: { enable_table_checkout: true } });
      component.onFinancialSplitLoaded(splitResult(2));
      expect(labels()).toContain('Cobrar cuentas');
      expect(labels()).toContain('Ver cuentas');
      expect(labels()).not.toContain('Dividir cuenta');
      component.openPay();
      expect(component.isSplitOpen()).toBeTrue();
      expect(component.isPayOpen()).toBeFalse();
    });

    it('with split, adding and cancelling items are blocked and cancel shows the reason', () => {
      component.onFinancialSplitLoaded(splitResult(2));
      expect(component.canRemoveItem(item(1, false))).toBeFalse();
      expect(component.removeDisabledReason(item(1, false))).toBe(component.splitLockedCancelReason);
      expect(component.splitLockedAddReason).toContain('quita la división');
      component.openAddItems();
      expect(component.isAddItemsOpen()).toBeFalse();
    });

    it('with table checkout and no split offers Cobrar and Dividir cuenta', () => {
      settings.set({ restaurant: { enable_table_checkout: true } });
      component.onFinancialSplitLoaded(null);
      expect(labels()).toContain('Cobrar');
      expect(labels()).toContain('Dividir cuenta');
      expect(component.financialSplitAccountCount()).toBeNull();
    });

    it('QUI-1321: passes the table_search_by_categories flag to the add-items modal (off by default)', () => {
      settings.set(null);
      expect(component.searchByCategoriesEnabled()).toBeFalse();
      settings.set({ restaurant: { table_search_by_categories: false } });
      expect(component.searchByCategoriesEnabled()).toBeFalse();
      settings.set({ restaurant: { table_search_by_categories: true } });
      expect(component.searchByCategoriesEnabled()).toBeTrue();
    });
  });

  /**
   * T8 — una cancelación que choca con una transacción vencida o con el pool
   * agotado llega como 503 SYS_BUSY_001. `TablesService.handleError` ya la
   * entrega como string con el mensaje exacto; la página lo muestra, libera
   * el botón y no permite un segundo envío mientras el primero está en vuelo.
   */
  describe('cancelar un ítem con el sistema ocupado (T8)', () => {
    const BUSY = 'El sistema está ocupado, intenta de nuevo en unos segundos';
    // Solo microtareas: los diálogos resuelven con promesas. Un macrotask
    // (setTimeout) dejaría correr el scheduler zoneless y su ngOnInit.
    const flush = async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    };
    const simple = (id: number): TableSessionOrderItem => ({
      ...item(id, false),
      item_type: 'physical',
      inventory_consumed_at_fire: false,
      kitchen_ticket_items: [],
    });

    it('onRemoveItem no abre otro diálogo mientras una cancelación sigue en vuelo', () => {
      component.session.set(session([simple(1), simple(2)]));
      dialog.confirm.and.resolveTo(false);
      component.removingItemId.set(1);

      component.onRemoveItem(simple(2));

      expect(dialog.confirm).not.toHaveBeenCalled();
      expect(api.cancelOrderItem).not.toHaveBeenCalled();
    });

    it('onRemoveItem con doble clic envía una sola cancelación', async () => {
      component.session.set(session([simple(1)]));
      dialog.confirm.and.resolveTo(true);
      dialog.prompt.and.resolveTo('Cliente se fue');
      const pending$ = new Subject<TableSession>();
      api.cancelOrderItem.and.returnValue(pending$.asObservable());

      component.onRemoveItem(simple(1));
      component.onRemoveItem(simple(1));
      await flush();

      expect(api.cancelOrderItem).toHaveBeenCalledTimes(1);
      expect(component.removingItemId()).toBe(1);
    });

    it('onRemoveItem muestra el mensaje 503 y libera el botón', async () => {
      component.session.set(session([simple(1)]));
      dialog.confirm.and.resolveTo(true);
      dialog.prompt.and.resolveTo('Cliente se fue');
      const pending$ = new Subject<TableSession>();
      api.cancelOrderItem.and.returnValue(pending$.asObservable());

      component.onRemoveItem(simple(1));
      await flush();
      pending$.error(BUSY);

      expect(toast.error).toHaveBeenCalledOnceWith(BUSY);
      expect(toast.success).not.toHaveBeenCalled();
      expect(component.removingItemId()).toBeNull();
    });

    for (const released of [true, false]) {
      it(`QUI-1492: al quitar un producto sin cocina, ${released ? 'avisa que el premio volvió' : 'no habla de premios si no había'}`, async () => {
        component.session.set(session([simple(1)]));
        dialog.confirm.and.resolveTo(true);
        dialog.prompt.and.resolveTo('Cliente se fue');
        toast.info.calls.reset();
        api.cancelOrderItem.and.returnValue(
          of({ ...session([simple(1)]), ...(released ? { loyalty_reward_released: true } : {}) }),
        );

        component.onRemoveItem(simple(1));
        await flush();

        expect(toast.success).toHaveBeenCalledOnceWith('Plato cancelado de la cuenta');
        expect(toast.info.calls.allArgs()).toEqual(
          released ? [['El premio volvió a la tarjeta del cliente: lo puede usar en otra compra.']] : [],
        );
      });
    }

    it('el modal de mesa muestra el 503, queda abierto, bloquea el doble envío y permite reintentar', () => {
      const prepared = item(1, false);
      component.session.set(session([prepared]));
      component.openItemCancellationModal(prepared);
      const pending$ = new Subject<TableSession>();
      api.cancelOrderItem.and.returnValue(pending$.asObservable());

      component.onCancellationConfirmed({ reason: 'Cliente se fue', destination: 'reuse' });
      component.onCancellationConfirmed({ reason: 'Cliente se fue', destination: 'reuse' });
      expect(api.cancelOrderItem).toHaveBeenCalledTimes(1);

      pending$.error(BUSY);

      expect(component.cancellationError()).toBe(BUSY);
      expect(component.cancellationTarget()).toEqual(prepared);
      expect(component.removingItemId()).toBeNull();
      expect(toast.success).not.toHaveBeenCalled();

      api.cancelOrderItem.and.returnValue(new Subject<TableSession>().asObservable());
      component.onCancellationConfirmed({ reason: 'Cliente se fue', destination: 'reuse' });
      expect(api.cancelOrderItem).toHaveBeenCalledTimes(2);
    });

    it('QUI-1333: imprime la comanda de corrección que devuelve el backend tras cancelar', () => {
      const prepared = item(1, false);
      component.session.set(session([prepared]));
      component.openItemCancellationModal(prepared);
      const printCorrection = spyOn((component as any).kitchenTicketPrint, 'printCorrection');
      api.cancelOrderItem.and.returnValue(
        of({ ...session([prepared]), kitchen_correction_document_ids: ['55:correction:7:1'] }),
      );

      component.onCancellationConfirmed({ reason: 'Cliente pidió menos', destination: 'reuse' });

      expect(printCorrection).toHaveBeenCalledOnceWith(['55:correction:7:1']);
    });

    it('QUI-1333: petición vieja: avisa que no se canceló nada y no imprime', () => {
      const prepared = item(1, false);
      component.session.set(session([prepared]));
      component.openItemCancellationModal(prepared);
      const printCorrection = spyOn((component as any).kitchenTicketPrint, 'printCorrection');
      api.cancelOrderItem.and.returnValue(of({ ...session([prepared]), item_cancel_stale: true }));

      component.onCancellationConfirmed({ reason: 'Cliente pidió menos', destination: 'reuse' });

      expect(toast.success).not.toHaveBeenCalled();
      expect(toast.warning).toHaveBeenCalledOnceWith(jasmine.stringContaining('no se canceló nada'));
      expect(printCorrection).not.toHaveBeenCalled();
    });
  });

  describe('QUI-1343: una mesa ya pagada no se cobra otra vez', () => {
    const REASON = 'La cuenta ya está pagada';
    const account = (paid: boolean, balance: number): TableSession => {
      const base = session([item(1, false)]);
      return {
        ...base,
        paid_at: paid ? '2026-12-22T14:00:00Z' : null,
        order: { ...base.order!, has_settled_payment: paid, balance_due: balance },
      };
    };
    const action = (id: string) => component.secondaryActions().find((a) => a.id === id)!;
    const split = (...states: string[]) => ({
      split_group_id: 5, retained_account: null,
      accounts: states.map((payment_state, i) => ({ id: i + 1, role: 'payable', payment_state })),
    }) as any;

    beforeEach(() => settings.set({ restaurant: { enable_table_checkout: true } }));

    it('pagada y sin saldo: Cobrar y Dividir cuenta deshabilitados con el motivo, y no abren nada', () => {
      component.session.set(account(true, 0));
      expect(action('pay')).toEqual(jasmine.objectContaining({ disabled: true, disabledReason: REASON }));
      expect(action('split')).toEqual(jasmine.objectContaining({ disabled: true, disabledReason: REASON }));
      component.openPay();
      component.openSplit();
      component.onPay({ store_payment_method_id: 3 } as TablePaymentSubmit);
      expect(component.isPayOpen()).toBeFalse();
      expect(component.isSplitOpen()).toBeFalse();
      expect(api.payTableSession).not.toHaveBeenCalled();
      expect(toast.warning).toHaveBeenCalledWith(REASON);
      expect(action('close').disabled).toBeFalsy();
      expect(component.headerActions().find((a) => a.id === 'view-order')?.visible).toBeTrue();
      expect(component.headerActions().find((a) => a.id === 'close')?.disabled).toBeFalse();
    });

    it('con productos agregados después del pago se cobra solo lo que falta, aunque siga `paid_at`', () => {
      component.session.set(account(true, 5000));
      expect(action('pay').disabled).toBeFalse();
      expect(component.amountToCharge()).toBe(5000);
      component.openPay();
      expect(component.isPayOpen()).toBeTrue();
    });

    it('QUI-1362: solo la propina de un cobro anulado se puede reemplazar', () => {
      const withTip = (paid: boolean, balance: number): TableSession => {
        const base = account(paid, balance);
        return { ...base, order: { ...base.order!, tip_amount: '10000.00' } };
      };
      component.session.set(withTip(false, 110000));
      expect(component.voidedTip()).toBe(10000);
      // Con un pago vigente, la propina ya se recibió: la nueva se suma.
      component.session.set(withTip(true, 8000));
      expect(component.voidedTip()).toBe(0);
      component.session.set(account(false, 100000));
      expect(component.voidedTip()).toBe(0);
    });

    it('con el pago anulado no se muestra «Pagada» aunque siga `paid_at`', () => {
      component.session.set(account(true, 0));
      expect(component.showsAsPaid()).toBeTrue();
      const voided = account(true, 20000);
      component.session.set({ ...voided, order: { ...voided.order!, has_settled_payment: false } });
      expect(component.showsAsPaid()).toBeFalse();
      expect(action('pay').disabled).toBeFalse();
    });

    it('cobrada no deja quitar productos; con el cobro anulado sí, y ya no dice que está cobrada', () => {
      const paid = account(true, 0);
      const product = { ...item(1, false), inventory_consumed_at_fire: false, kitchen_ticket_items: [] };
      const withProduct = (settled: boolean, balance: number): TableSession => ({
        ...paid,
        order: { ...paid.order!, order_items: [product], has_settled_payment: settled, balance_due: balance },
      });
      component.session.set(withProduct(true, 0));
      expect(component.isAccountCharged()).toBeTrue();
      expect(component.canRemoveItem(product)).toBeFalse();
      component.session.set(withProduct(false, 20000));
      expect(component.isAccountCharged()).toBeFalse();
      expect(component.canRemoveItem(product)).toBeTrue();
    });

    it('otro equipo cobra y luego anula: la mesa abierta vuelve sola a «Cobrar»', () => {
      // El segundo aviso llega pegado al primero: se lee al cerrar la ventana.
      jasmine.clock().install();
      live();
      component.session.set(account(false, 20000));
      api.getSession.and.returnValue(of(account(true, 0)));
      TestBed.tick();
      sseEvent.set({ type: 'session_paid', data: { table_session_id: 7, order_id: 30 } });
      TestBed.tick();
      expect(action('pay').disabled).toBeTrue();
      expect(component.isAccountCharged()).toBeTrue();

      const voided = account(true, 20000);
      api.getSession.and.returnValue(of({ ...voided, order: { ...voided.order!, has_settled_payment: false } }));
      sseEvent.set({ type: 'order.list_updated', data: { order_id: 30, reason: 'payment' } });
      TestBed.tick();
      jasmine.clock().tick(LIVE_RELOAD_WINDOW_MS);
      jasmine.clock().uninstall();
      TestBed.tick();
      expect(action('pay').disabled).toBeFalse();
      expect(component.showsAsPaid()).toBeFalse();
      expect(component.isAccountCharged()).toBeFalse();
    });

    it('pagada completa por QR (sin `paid_at`) se muestra «Pagada»', () => {
      component.session.set({ ...account(true, 0), paid_at: null });
      expect(component.showsAsPaid()).toBeTrue();
      expect(action('pay').disabled).toBeTrue();
    });

    it('sin pagos cobra el total', () => {
      component.session.set(account(false, 20000));
      expect(action('pay').disabled).toBeFalse();
      expect(component.pendingBalance()).toBe(0);
      expect(component.amountToCharge()).toBe(20000);
    });

    it('dividida: se cobra mientras quede una cuenta por pagar; pagadas todas, solo se ven', () => {
      component.session.set(account(false, 20000));
      component.onFinancialSplitLoaded(split('paid', 'unpaid'));
      expect(action('pay').disabled).toBeFalse();
      component.onFinancialSplitLoaded(split('paid', 'paid'));
      expect(action('pay')).toEqual(jasmine.objectContaining({ disabled: true, disabledReason: REASON }));
      expect(action('split').disabled).toBeFalse();
    });

    it('otro equipo cobra la mesa: el cobro abierto se cierra y «Cobrar» queda deshabilitado sin recargar', () => {
      component.session.set(account(false, 20000));
      component.openPay();
      // Los efectos corren con la detección de cambios, que también dispara ngOnInit.
      Object.assign(kdsSse, { connect: () => {} });
      Object.assign(api, { listPayments: () => of(accountPayments()) });
      api.getSession.and.returnValue(new Subject<TableSession>());
      sseEvent.set({ type: 'session_paid', data: { table_session_id: 7, order_id: 30 } });
      TestBed.tick();
      expect(action('pay').disabled).toBeTrue();
      expect(component.isPayOpen()).toBeFalse();
      expect(toast.warning).toHaveBeenCalledOnceWith(REASON);
    });

    /** Los efectos corren con la detección de cambios, que también dispara ngOnInit. */
    const live = () => {
      Object.assign(kdsSse, { connect: () => {} });
      Object.assign(api, { listPayments: () => of(accountPayments()) });
    };

    it('un pago parcial confirmado en otro equipo actualiza lo que falta por cobrar', () => {
      live();
      component.session.set(account(false, 20000));
      api.getSession.and.returnValue(new Subject<TableSession>());
      TestBed.tick();
      component.openPay();
      expect(component.amountToCharge()).toBe(20000);
      api.getSession.and.returnValue(of(account(true, 8000)));
      sseEvent.set({ type: 'payment.confirmed', data: { table_session_id: 7 } });
      TestBed.tick();
      expect(component.amountToCharge()).toBe(8000);
      expect(component.isPayOpen()).toBeTrue();
    });

    it('QUI-1351: un pago nuevo o confirmado desde la orden llega solo a la mesa', () => {
      live();
      component.session.set(account(false, 20000));
      api.getSession.and.returnValue(new Subject<TableSession>());
      TestBed.tick();
      expect(component.pendingPayments().length).toBe(0);

      accountPayments.set([{ id: 9, state: 'pending' }]);
      sseEvent.set({ type: 'payment.pending', data: { table_session_id: 7 } });
      TestBed.tick();
      expect(component.pendingPayments().map((p) => p.id)).toEqual([9]);

      // La misma ventana abierta aquí se cierra: no se confirma dos veces.
      component.openConfirmPayment(component.pendingPayments()[0]);
      expect(component.isConfirmOpen()).toBeTrue();
      accountPayments.set([{ id: 9, state: 'succeeded' }]);
      sseEvent.set({ type: 'order.list_updated', data: { order_id: 30, reason: 'payment' } });
      TestBed.tick();
      expect(component.pendingPayments().length).toBe(0);
      expect(component.receivedPayments().map((p) => p.id)).toEqual([9]);
      expect(component.isConfirmOpen()).toBeFalse();
    });

    it('QUI-1351: otro equipo usa «Cobrar» y el pago por confirmar se anula: la ventana se cierra', () => {
      live();
      component.session.set(account(false, 20000));
      api.getSession.and.returnValue(new Subject<TableSession>());
      TestBed.tick();
      accountPayments.set([{ id: 9, state: 'pending' }]);
      sseEvent.set({ type: 'payment.pending', data: { table_session_id: 7 } });
      TestBed.tick();
      component.openConfirmPayment(component.pendingPayments()[0]);
      const before = component.splitRefreshKey();

      accountPayments.set([{ id: 10, state: 'succeeded' }]);
      sseEvent.set({ type: 'session_paid', data: { table_session_id: 7, order_id: 30 } });
      TestBed.tick();
      sseEvent.set({ type: 'order.list_updated', data: { order_id: 30, reason: 'payment' } });
      TestBed.tick();
      expect(component.pendingPayments().length).toBe(0);
      expect(component.isConfirmOpen()).toBeFalse();
      expect(component.splitRefreshKey()).toBeGreaterThan(before);
    });

    it('QUI-1351: el pago de otra orden no recarga esta mesa', () => {
      live();
      component.session.set(account(false, 20000));
      api.getSession.and.returnValue(new Subject<TableSession>());
      TestBed.tick();
      accountPayments.set([{ id: 9, state: 'pending' }]);
      sseEvent.set({ type: 'order.list_updated', data: { order_id: 999, reason: 'payment' } });
      TestBed.tick();
      expect(component.pendingPayments().length).toBe(0);
    });

    it('QUI-1351: sin permiso de caja se ve «Lo confirma caja» y no se abre la confirmación', () => {
      permissions.set(['store:table_sessions:update']);
      component.session.set(account(false, 20000));
      const pending = { id: 9, amount: '20000' } as any;
      expect(component.confirmBlockedReason(pending)).toBe('Lo confirma caja');
      component.openConfirmPayment(pending);
      expect(component.isConfirmOpen()).toBeFalse();
    });

    it('QUI-1488: confirmar una transferencia que espera al banco no dice «Pago confirmado»', () => {
      component.session.set(account(false, 20000));
      api.getSession.and.returnValue(new Subject<TableSession>());
      const confirmPayment = jasmine.createSpy().and.returnValues(
        of({ state: 'pending', payment_id: 9, awaiting_transfer: true }),
        of({ state: 'succeeded', payment_id: 9 }),
      );
      Object.assign(api, { confirmPayment, listPayments: () => of([]) });

      component.onConfirmPayment({ payment_id: 9 } as any);
      expect(toast.info).toHaveBeenCalledOnceWith(jasmine.stringContaining('Transferencia por verificar en Pagos'));
      expect(toast.success).not.toHaveBeenCalled();

      component.onConfirmPayment({ payment_id: 9 } as any);
      expect(toast.success).toHaveBeenCalledOnceWith('Pago confirmado');
    });

    it('QUI-1488: la transferencia que Pagos rechazó no se confirma de nuevo', () => {
      component.session.set(account(false, 20000));
      expect(component.confirmBlockedReason({ id: 9, amount: '20000', bank_rejected: true } as any)).toContain('no llegó');
    });

    it('QUI-1519: si la tienda no cobra en la mesa, «Registrar pago» abre el cobro en la orden', () => {
      component.session.set(account(false, 20000));
      settings.set({ restaurant: { enable_table_checkout: false } });
      (component as unknown as { registerReports(): void }).registerReports();
      expect(component.isPayOpen()).toBeFalse();
      expect(router.navigate).toHaveBeenCalledOnceWith(['/admin/orders', 30], { queryParams: { pagar: 1 } });
    });

    it('al cobrar pide el ticket de la orden una vez, antes de releer la mesa', () => {
      component.session.set(account(false, 20000));
      api.payTableSession.and.returnValue(of({}));
      api.getSession.and.returnValue(new Subject<TableSession>());
      component.onPay({ store_payment_method_id: 3 } as TablePaymentSubmit);
      expect(saleTicket.afterCharge).toHaveBeenCalledOnceWith(30);
      expect(saleTicket.afterCharge).toHaveBeenCalledBefore(api.getSession);
    });

    it('salir con el cobro en vuelo no lo corta: el ticket se pide y la pantalla no se toca', () => {
      component.session.set(account(false, 20000));
      const charge$ = new Subject<any>();
      api.payTableSession.and.returnValue(charge$);
      component.onPay({ store_payment_method_id: 3 } as TablePaymentSubmit);
      api.getSession.calls.reset();
      TestBed.resetTestingModule();
      expect(charge$.observed).toBeTrue();
      charge$.next({});
      expect(saleTicket.afterCharge).toHaveBeenCalledOnceWith(30);
      expect(api.getSession).not.toHaveBeenCalled();
    });

    it('al confirmar un pago pide el ticket; un cobro rechazado no', () => {
      component.session.set(account(false, 20000));
      api.getSession.and.returnValue(new Subject<TableSession>());
      api.payTableSession.and.returnValue(throwError(() => 'La cuenta cambió'));
      component.onPay({ store_payment_method_id: 3 } as TablePaymentSubmit);
      expect(saleTicket.afterCharge).not.toHaveBeenCalled();

      Object.assign(api, {
        confirmPayment: () => of({ state: 'succeeded', payment_id: 9 }),
        listPayments: () => of([]),
      });
      component.onConfirmPayment({ payment_id: 9 } as any);
      expect(saleTicket.afterCharge).toHaveBeenCalledOnceWith(30, { invoice: false });
    });

    it('si la transferencia espera al banco, sigue ese pago; confirmar otro no sigue ninguno', () => {
      component.session.set(account(false, 20000));
      api.getSession.and.returnValue(new Subject<TableSession>());
      const confirm = (answer: object) => {
        Object.assign(api, { confirmPayment: () => of(answer), listPayments: () => of([]) });
        component.onConfirmPayment({ payment_id: 9 } as any);
      };
      confirm({ state: 'succeeded', payment_id: 8 });
      expect(saleTicket.trackTransfer).not.toHaveBeenCalled();
      const waiting = { state: 'pending' as const, payment_id: 9, awaiting_transfer: true };
      confirm(waiting);
      expect(saleTicket.trackTransfer).toHaveBeenCalledOnceWith(30, waiting);
    });

    it('si se pierde la respuesta al cobrar o al confirmar, el ticket se pide igual', () => {
      component.session.set(account(false, 20000));
      api.getSession.and.returnValue(new Subject<TableSession>());
      const lost = (...args: unknown[]) => {
        (args.at(-1) as () => void)();
        return throwError(() => 'Error del servidor');
      };
      api.payTableSession.and.callFake(lost);
      component.onPay({ store_payment_method_id: 3 } as TablePaymentSubmit);
      expect(saleTicket.afterCharge).toHaveBeenCalledOnceWith(30, { uncertain: true, since: jasmine.any(Number) });

      saleTicket.afterCharge.calls.reset();
      Object.assign(api, { confirmPayment: lost, listPayments: () => of([]) });
      component.onConfirmPayment({ payment_id: 9 } as any);
      expect(saleTicket.afterCharge).toHaveBeenCalledOnceWith(30, { invoice: false, uncertain: true, since: jasmine.any(Number) });
    });

    it('un pago que otro equipo ya confirmó no repite el ticket', () => {
      component.session.set(account(false, 20000));
      api.getSession.and.returnValue(new Subject<TableSession>());
      const repeated = of({ state: 'succeeded', payment_id: 9, payment_confirmation_applied: false });
      const confirmPayment = jasmine.createSpy('confirmPayment').and.returnValue(repeated);
      Object.assign(api, { confirmPayment, listPayments: () => of([]) });
      component.onConfirmPayment({ payment_id: 9 } as any);
      expect(saleTicket.afterCharge).not.toHaveBeenCalled();

      // Tras un intento sin respuesta decide la fecha del pago.
      confirmPayment.and.returnValue(
        of({ state: 'succeeded', payment_id: 9, payment_confirmation_applied: false, lost_since: 123 }),
      );
      component.onConfirmPayment({ payment_id: 9 } as any);
      expect(saleTicket.afterCharge.calls.mostRecent().args[1]).toEqual({ invoice: false, uncertain: true, since: 123 });
    });

    it('envía el monto que vio el cajero', () => {
      component.session.set(account(true, 8000));
      api.payTableSession.and.returnValue(new Subject<any>());
      component.onPay({ store_payment_method_id: 3 } as TablePaymentSubmit);
      expect(api.payTableSession).toHaveBeenCalledOnceWith(
        jasmine.objectContaining({ total_amount: 20000, expected_amount_due: 8000 }),
        jasmine.any(Function),
      );
    });

    it('QUI-1362: si se quitó la propina del cobro anulado, el 0 llega al servidor', () => {
      component.session.set(account(false, 20000));
      api.payTableSession.and.returnValue(new Subject<any>());
      component.onPay({ store_payment_method_id: 3, tip_amount: 0 } as TablePaymentSubmit);
      expect(api.payTableSession).toHaveBeenCalledOnceWith(
        jasmine.objectContaining({ tip_amount: 0 }), jasmine.any(Function),
      );
    });

    it('si el aviso llega con un cobro en curso, la ventana se cierra al terminar rechazado', () => {
      live();
      component.session.set(account(false, 20000));
      api.getSession.and.returnValue(new Subject<TableSession>());
      TestBed.tick();
      const charge$ = new Subject<any>();
      api.payTableSession.and.returnValue(charge$);
      component.openPay();
      component.onPay({ store_payment_method_id: 3 } as TablePaymentSubmit);
      sseEvent.set({ type: 'session_paid', data: { table_session_id: 7, order_id: 30 } });
      TestBed.tick();
      expect(component.isPayOpen()).toBeTrue();
      charge$.error('La cuenta ya está pagada: no queda saldo por cobrar.');
      TestBed.tick();
      expect(component.isPayOpen()).toBeFalse();
    });

    it('«Confirmar» se bloquea si la cuenta está pagada o el pago supera lo que falta', () => {
      const pending = { id: 9, amount: '20000' } as any;
      component.session.set(account(false, 20000));
      expect(component.confirmBlockedReason(pending)).toBeNull();
      component.session.set(account(true, 8000));
      expect(component.confirmBlockedReason(pending)).toContain('supera lo que falta');
      component.session.set(account(true, 0));
      expect(component.confirmBlockedReason(pending)).toBe(REASON);
      component.openConfirmPayment(pending);
      expect(component.isConfirmOpen()).toBeFalse();
    });

    it('cobrada completa no ofrece agregar productos; con saldo y en borrador sí', () => {
      const withState = (paid: boolean, balance: number, state: string) => {
        const base = account(paid, balance);
        return { ...base, order: { ...base.order!, state } };
      };
      component.session.set(withState(true, 0, 'finished'));
      component.openAddItems();
      expect(component.isAddItemsOpen()).toBeFalse();
      expect(toast.warning).toHaveBeenCalledWith(component.addItemsBlockedReason()!);
      component.session.set(withState(true, 5000, 'draft'));
      expect(component.addItemsBlockedReason()).toBeNull();
    });

    it('si el servidor rechaza el cobro trae el saldo real', () => {
      component.session.set(account(false, 20000));
      api.payTableSession.and.returnValue(throwError(() => 'La cuenta ya está pagada: no queda saldo por cobrar.'));
      api.getSession.and.returnValue(of(account(true, 0)));
      component.onPay({ store_payment_method_id: 3 } as TablePaymentSubmit);
      expect(action('pay').disabled).toBeTrue();
    });
  });

  describe('QUI-1303: después de cobrar desde la mesa', () => {
    const PAID_AT = '2026-12-19T13:00:00Z';
    const delivered = (id: number): TableSessionOrderItem => ({
      ...item(id, false),
      delivered_at: '2026-12-19T12:40:00Z',
      kitchen_ticket_items: [{ id: id + 100, status: 'delivered', kitchen_ticket_id: 50 }],
    });
    const withOrder = (
      base: TableSession,
      patch: Partial<TableSession>,
      state = 'processing',
    ): TableSession => ({ ...base, ...patch, order: { ...base.order!, state } });
    // Solo microtareas: un macrotask dispararía la detección de cambios
    // zoneless (y su ngOnInit con SSE), que este spec nunca ejecuta.
    const flush = async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    };

    let finish: jasmine.Spy;

    beforeEach(() => {
      finish = spyOn(TestBed.inject(PanelHistoryService), 'finish');
      api.payTableSession.and.returnValue(of({}));
      api.getOrderReassignmentEvidence.and.returnValue(of({
        id: 30, state: 'processing', total_paid: '20000', active_financial_split_id: null,
        payments: [], invoices: [],
      }));
    });

    it('con algo por entregar pregunta «¿Desea cerrar mesa?» y «Sí» usa el mismo cierre de «Cerrar mesa»', async () => {
      const open = session([item(1, false)]);
      component.session.set(open);
      api.getSession.and.returnValue(of(withOrder(open, { paid_at: PAID_AT })));
      api.closeSession.and.returnValue(of(withOrder(open, { paid_at: PAID_AT, closed_at: PAID_AT })));
      dialog.confirm.and.resolveTo(true);

      component.onPay({ store_payment_method_id: 3 } as TablePaymentSubmit);
      await flush();

      expect(dialog.confirm).toHaveBeenCalledOnceWith(jasmine.objectContaining({
        title: '¿Desea cerrar mesa?',
        confirmText: 'Sí cerrar mesa',
        cancelText: 'No cerrar mesa',
      }), { size: 'md' });
      expect(api.closeSession).toHaveBeenCalledOnceWith(7);
      expect(orders.flowConfirmDelivery).not.toHaveBeenCalled();
      expect(toast.success).toHaveBeenCalledWith('Cobro realizado y mesa cerrada');
      // «Atrás» no reabre la mesa cerrada (QUI-1374).
      expect(finish).toHaveBeenCalledBefore(router.navigate);
      expect(router.navigate).toHaveBeenCalledWith(['/admin/restaurant-ops/tables']);
    });

    it('QUI-1488: si la transferencia espera al banco, lo dice y no ofrece cerrar', async () => {
      component.session.set(session([delivered(1)]));
      api.payTableSession.and.returnValue(of({ order: { id: 30, awaiting_transfer: true } }));

      component.onPay({ store_payment_method_id: 3 } as TablePaymentSubmit);
      await flush();

      expect(toast.info).toHaveBeenCalledOnceWith(jasmine.stringContaining('Transferencia por verificar en Pagos'));
      expect(toast.success).not.toHaveBeenCalled();
      expect(dialog.confirm).not.toHaveBeenCalled();
      expect(api.closeSession).not.toHaveBeenCalled();
    });

    it('QUI-1488: mientras espera no se vuelve a cobrar', () => {
      const open = session([item(1, false)]);
      component.session.set({ ...open, order: { ...open.order!, awaiting_transfer: true } });

      component.openPay();
      component.onPay({ store_payment_method_id: 3 } as TablePaymentSubmit);

      expect(component.isPayOpen()).toBeFalse();
      expect(api.payTableSession).not.toHaveBeenCalled();
      expect(toast.warning).toHaveBeenCalledWith('Transferencia por verificar en Pagos');
      component.openAddItems();
      expect(component.isAddItemsOpen()).toBeFalse();
      expect(component.addItemsBlockedReason()).toBe('Transferencia por verificar en Pagos');

      // Solo espera el pago por QR de un comensal: la cuenta sigue abierta.
      component.session.set({ ...open, order: { ...open.order!, state: 'draft', awaiting_transfer: true } });
      expect(component.addItemsBlockedReason()).toBeNull();
    });

    it('«No cerrar mesa» deja la mesa abierta, sin cambios', async () => {
      const open = session([item(1, false)]);
      component.session.set(open);
      api.getSession.and.returnValue(of(withOrder(open, { paid_at: PAID_AT })));
      dialog.confirm.and.resolveTo(false);

      component.onPay({ store_payment_method_id: 3 } as TablePaymentSubmit);
      await flush();

      expect(finish).not.toHaveBeenCalled();
      expect(api.closeSession).not.toHaveBeenCalled();
      expect(orders.flowConfirmDelivery).not.toHaveBeenCalled();
      expect(toast.success).toHaveBeenCalledWith(
        'Cobro realizado. La mesa sigue abierta: ciérrala desde «Cerrar mesa».',
      );
    });

    it('todo entregado y la cuenta saldada: cierra la mesa sola y finaliza la orden, sin preguntar', async () => {
      const open = session([delivered(1), { ...item(2, false), cancelled_at: '2026-12-19T12:00:00Z' }]);
      component.session.set(open);
      api.getSession.and.returnValue(of(withOrder(open, { paid_at: PAID_AT })));
      api.closeSession.and.returnValue(of(withOrder(open, { paid_at: PAID_AT, closed_at: PAID_AT })));
      (orders.flowConfirmDelivery as jasmine.Spy).and.returnValue(of({ id: 30 }));

      component.onPay({ store_payment_method_id: 3 } as TablePaymentSubmit);
      await flush();

      expect(dialog.confirm).not.toHaveBeenCalled();
      expect(api.closeSession).toHaveBeenCalledOnceWith(7);
      expect(orders.flowConfirmDelivery).toHaveBeenCalledOnceWith('30');
      expect(toast.success).toHaveBeenCalledWith(
        'Cobro realizado. Todo estaba entregado: mesa cerrada y orden finalizada.',
      );
      expect(router.navigate).toHaveBeenCalledWith(['/admin/restaurant-ops/tables']);
    });

    it('todo entregado pero la cuenta sin saldar (pago por confirmar): pregunta, no cierra sola', async () => {
      const open = session([delivered(1)]);
      component.session.set(open);
      api.getSession.and.returnValue(of(withOrder(open, { paid_at: null }, 'pending_payment')));
      dialog.confirm.and.resolveTo(false);

      component.onPay({ store_payment_method_id: 3 } as TablePaymentSubmit);
      await flush();

      expect(dialog.confirm).toHaveBeenCalledTimes(1);
      expect(api.closeSession).not.toHaveBeenCalled();
      expect(orders.flowConfirmDelivery).not.toHaveBeenCalled();
    });

    it('si cerrar falla (p. ej. saldo pendiente), muestra el motivo y la mesa queda abierta', async () => {
      const open = session([item(1, false)]);
      component.session.set(open);
      api.getSession.and.returnValue(of(withOrder(open, {})));
      api.closeSession.and.returnValue(throwError(() => 'No se puede cerrar la mesa: falta cobrar $20.000.'));
      dialog.confirm.and.resolveTo(true);

      component.onPay({ store_payment_method_id: 3 } as TablePaymentSubmit);
      await flush();

      expect(toast.error).toHaveBeenCalledOnceWith('No se puede cerrar la mesa: falta cobrar $20.000.');
      expect(component.isClosing()).toBeFalse();
      expect(router.navigate).not.toHaveBeenCalled();
    });

    it('«Cerrar mesa» sigue igual: confirma, cierra y avisa', async () => {
      const open = session([item(1, false)]);
      component.session.set(open);
      api.closeSession.and.returnValue(of(withOrder(open, { closed_at: PAID_AT })));
      dialog.confirm.and.resolveTo(true);

      component.closeSession();
      await flush();

      expect(api.closeSession).toHaveBeenCalledOnceWith(7);
      expect(toast.success).toHaveBeenCalledOnceWith('Mesa cerrada correctamente');
      expect(component.isClosing()).toBeFalse();
      expect(component.session()?.closed_at).toBe(PAID_AT);
    });
  });

  // QUI-1324 — «Imprimir ticket» de la mesa = el del detalle de la orden.
  describe('Imprimir ticket (QUI-1324)', () => {
    let posTicket: jasmine.SpyObj<PosTicketService>;
    beforeEach(() => {
      posTicket = TestBed.inject(PosTicketService) as jasmine.SpyObj<PosTicketService>;
    });

    it('imprime la orden de la mesa por el mismo camino que el detalle de la orden', async () => {
      posTicket.printOrderTicket.and.resolveTo({ documents: 1, pages: 1, copies: 1, format: 'thermal_80' } as never);
      component.session.set(session([item(1, false)]));

      expect(component.canPrintTicket()).toBeTrue();
      await component.printTicket();

      expect(posTicket.printOrderTicket).toHaveBeenCalledOnceWith(30);
      expect(component.ticketPrinting()).toBeFalse();
      expect(toast.error).not.toHaveBeenCalled();
    });

    it('si el gateway falla avisa y libera el botón', async () => {
      posTicket.printOrderTicket.and.rejectWith(new Error('gateway caído'));
      component.session.set(session([item(1, false)]));

      await component.printTicket();

      expect(toast.error).toHaveBeenCalledOnceWith('No se pudo imprimir el ticket');
      expect(component.ticketPrinting()).toBeFalse();
    });

    it('no ofrece el botón en una mesa cerrada ni sin líneas activas', () => {
      component.session.set({ ...session([item(1, false)]), closed_at: '2026-09-23T12:10:00Z' });
      expect(component.canPrintTicket()).toBeFalse();
      component.session.set(session([]));
      expect(component.canPrintTicket()).toBeFalse();
    });
  });

  // M4 — la cuenta abierta en dos equipos: lo que agrega uno lo ve el otro.
  describe('productos cambiados en otro equipo (M4)', () => {
    const account = (total: number, ids = [1]): TableSession => {
      const base = session(ids.map((id) => item(id, false)));
      return { ...base, order: { ...base.order!, grand_total: String(total), subtotal_amount: String(total), balance_due: total } };
    };
    const notice = () => { itemsSeq.set(++received); TestBed.tick(); };
    const settle = () => { jasmine.clock().tick(LIVE_RELOAD_WINDOW_MS); TestBed.tick(); };

    beforeEach(() => {
      jasmine.clock().install();
      settings.set({ restaurant: { enable_table_checkout: true } });
      Object.assign(kdsSse, { connect: () => {} });
      Object.assign(api, { listPayments: () => of([]) });
      api.getSession.and.returnValue(of(account(6000)));
      TestBed.tick();
      settle();
      api.getSession.calls.reset();
    });
    afterEach(() => jasmine.clock().uninstall());

    it('pasa sola de $6.000 a $10.000, con una sola lectura por ráfaga y sin avisos en pantalla', () => {
      expect(component.amountToCharge()).toBe(6000);
      api.getSession.and.returnValue(of(account(10000, [1, 2])));
      notice(); notice(); notice();
      settle();
      settle();
      expect(api.getSession).toHaveBeenCalledOnceWith(7);
      expect(component.amountToCharge()).toBe(10000);
      expect(component.items().length).toBe(2);
      expect(component.isLoading()).toBeFalse();
      expect(toast.warning).not.toHaveBeenCalled();
    });

    it('con el cobro abierto la ventana sigue, el total es el nuevo y se avisa una vez', () => {
      component.openPay();
      api.getSession.and.returnValue(of(account(10000, [1, 2])));
      notice();
      settle();
      expect(component.isPayOpen()).toBeTrue();
      expect(component.amountToCharge()).toBe(10000);
      expect(toast.warning).toHaveBeenCalledOnceWith(ACCOUNT_CHANGED_WHILE_CHARGING);
      // Un cambio que no mueve el total no interrumpe.
      notice();
      settle();
      expect(toast.warning).toHaveBeenCalledTimes(1);
    });

    it('no cierra lo que el mesero tiene abierto ni borra la nota sin guardar', () => {
      component.isAddItemsOpen.set(true);
      component.isSplitOpen.set(true);
      component.isInformalNotesOpen.set(true);
      component.informalNotesDraft.set('Sin cebolla');
      api.getSession.and.returnValue(of(account(10000, [1, 2])));
      notice();
      settle();
      expect(component.amountToCharge()).toBe(10000);
      expect(component.isAddItemsOpen()).toBeTrue();
      expect(component.isSplitOpen()).toBeTrue();
      expect(component.isInformalNotesOpen()).toBeTrue();
      expect(component.informalNotesDraft()).toBe('Sin cebolla');
    });

    it('una lectura pedida antes de agregar aquí no quita lo agregado: se vuelve a leer', () => {
      const old = new Subject<TableSession>();
      api.getSession.and.returnValue(old);
      notice();
      settle();
      api.addItems.and.returnValue(of(account(15000, [1, 2, 3])));
      component.onAddItems([{ product_id: 3, quantity: 1 } as TableSessionAddItem]);
      api.getSession.and.returnValue(of(account(19000, [1, 2, 3, 4])));
      old.next(account(10000, [1, 2]));
      expect(component.amountToCharge()).toBe(15000);
      settle();
      expect(api.getSession).toHaveBeenCalledTimes(2);
      expect(component.amountToCharge()).toBe(19000);
    });

    it('dos lecturas que llegan al revés: queda la más nueva', () => {
      const first = new Subject<TableSession>();
      const second = new Subject<TableSession>();
      api.getSession.and.returnValues(first, second);
      notice();
      settle();
      notice();
      settle();
      second.next(account(12000, [1, 2, 3]));
      first.next(account(10000, [1, 2]));
      settle();
      expect(component.amountToCharge()).toBe(12000);
    });

    it('una mesa ya cerrada no se relee', () => {
      component.session.set({ ...account(6000), closed_at: '2026-12-25T12:00:00Z' });
      TestBed.tick();
      notice();
      settle();
      expect(api.getSession).not.toHaveBeenCalled();
    });

    it('dos toques seguidos en «Agregar a la mesa» agregan una sola vez', () => {
      api.addItems.and.returnValue(new Subject<TableSession>());
      const line = [{ product_id: 3, quantity: 1 } as TableSessionAddItem];
      component.onAddItems(line);
      component.onAddItems(line);
      expect(api.addItems).toHaveBeenCalledTimes(1);
    });
  });

  describe('QUI-1492: premio de la tarjeta de fidelidad', () => {
    const reward = { id: 7, reward_type: 'product', product_id: 9, variant_id: null } as LoyaltyReward;
    const withCustomer = (items: TableSessionOrderItem[]): TableSession => {
      const opened = session(items);
      return { ...opened, order: { ...opened.order!, customer: { id: 5, first_name: 'Ana', last_name: 'Prueba' } } };
    };
    let applyCoupon: jasmine.Spy;

    beforeEach(() => {
      applyCoupon = jasmine.createSpy('applyOrderCoupon').and.returnValue(of({}));
      (orders as any).applyOrderCoupon = applyCoupon;
      spyOn(TestBed.inject(LoyaltyCounterService), 'prepare').and.returnValue(
        of({ coupon_code: 'PREMIO-ABCD2345', product_id: 9, variant_id: null }),
      );
      api.getSession.and.returnValue(of(withCustomer([])));
    });

    it('agrega el producto que falta, pone el premio y relee la cuenta', () => {
      component.session.set(withCustomer([]));
      api.addItems.and.returnValue(of(withCustomer([item(9, false)])));
      component.onUseLoyaltyReward(reward);
      expect(api.addItems).toHaveBeenCalledOnceWith(7, [
        { product_id: 9, product_variant_id: undefined, quantity: 1 },
      ]);
      expect(applyCoupon).toHaveBeenCalledOnceWith(30, 'PREMIO-ABCD2345');
      expect(api.getSession).toHaveBeenCalled();
    });

    it('si el producto no se pudo agregar, no pone el premio', () => {
      component.session.set(withCustomer([]));
      api.addItems.and.returnValue(throwError(() => 'Sin existencias'));
      component.onUseLoyaltyReward(reward);
      expect(applyCoupon).not.toHaveBeenCalled();
    });

    it('si pide variante u opciones, lo dice y se pone solo cuando lo agregan a mano', () => {
      component.session.set(withCustomer([]));
      api.addItems.and.returnValue(throwError(() => 'Elige una variante'));
      component.onUseLoyaltyReward(reward);
      expect(component.loyaltyNote()).toContain('Agrega');
      // Sin el producto, la cuenta se puede cobrar sin el premio.
      expect(component.chargeBlockedReason()).toBeNull();

      api.addItems.and.returnValue(of(withCustomer([{ ...item(9, false), product_variant_id: 3 }])));
      component.onAddItems([{ product_id: 9, product_variant_id: 3, quantity: 1 } as TableSessionAddItem]);
      expect(applyCoupon).toHaveBeenCalledOnceWith(30, 'PREMIO-ABCD2345');
      expect(component.loyaltyNote()).toBe('');
    });

    it('mientras se pone el premio no se cobra; al terminar o fallar, sí', () => {
      component.session.set(withCustomer([]));
      const added = new Subject<TableSession>();
      const applied = new Subject<object>();
      api.addItems.and.returnValue(added);
      applyCoupon.and.returnValue(applied);
      component.onUseLoyaltyReward(reward);
      const tryToPay = () => {
        component.onPay({ store_payment_method_id: 3 } as TablePaymentSubmit);
        expect(api.payTableSession).not.toHaveBeenCalled();
        expect(component.chargeBlockedReason()).toContain('premio');
      };
      tryToPay();
      added.next(withCustomer([item(9, false)]));
      added.complete();
      expect(applyCoupon).toHaveBeenCalledTimes(1);
      tryToPay();
      applied.error('Ya no sirve');
      expect(component.chargeBlockedReason()).toBeNull();
    });

    it('«Consumidor final» no tiene tarjeta', () => {
      const shared = withCustomer([]);
      component.session.set({
        ...shared, order: { ...shared.order!, customer: { ...shared.order!.customer!, is_final_consumer: true } },
      });
      expect(component.loyaltyCustomer()).toBeNull();
      component.onUseLoyaltyReward(reward);
      expect(TestBed.inject(LoyaltyCounterService).prepare).not.toHaveBeenCalled();
    });

    it('al cobrar dice qué sumó y olvida la tarjeta mostrada', async () => {
      const loyalty = TestBed.inject(LoyaltyCounterService);
      Object.assign(loyalty, { open: signal(true) });
      spyOn(loyalty, 'forget');
      const saleResult = spyOn(loyalty, 'saleResult').and.returnValue(
        of({
          status: 'done', has_card: true, stamps: 1, reason: null, reason_facts: null,
          card: { stamps_balance: 4, stamps_required: 8 }, rewards: [],
        } as unknown as LoyaltySaleResult),
      );
      component.session.set(withCustomer([item(9, false)]));
      const paid = { ...withCustomer([item(9, false)]), paid_at: '2026-12-30T12:00:00Z' };
      dialog.confirm.and.resolveTo(false);
      api.payTableSession.and.returnValue(of(paid));
      api.getSession.and.returnValue(of(paid));
      component.onPay({ store_payment_method_id: 3 } as TablePaymentSubmit);
      await Promise.resolve();
      expect(saleResult).toHaveBeenCalledOnceWith(30);
      expect(loyalty.forget).toHaveBeenCalledOnceWith(5);
      expect(toast.info).toHaveBeenCalledWith('Sumó 1 sello. Tarjeta de fidelidad: 4 de 8');
    });

    it('quitarlo limpia el código, y en una cuenta dividida no se usa', () => {
      component.session.set(withCustomer([]));
      component.onRemoveLoyaltyReward();
      expect(applyCoupon).toHaveBeenCalledOnceWith(30, null);
      component.hasFinancialSplit.set(true);
      component.onUseLoyaltyReward(reward);
      expect(applyCoupon).toHaveBeenCalledTimes(1);
      expect(api.addItems).not.toHaveBeenCalled();
    });
  });
});
