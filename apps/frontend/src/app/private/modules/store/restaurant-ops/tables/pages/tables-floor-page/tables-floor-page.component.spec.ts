import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { map, Observable, of, Subject, throwError, timer } from 'rxjs';

import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../../../shared/components/index';
import {
  KitchenTicketItemRef,
  Table,
  TableSession,
  TableSessionOrderItem,
} from '../../interfaces';
import { AdminTablesSseService } from '../../services/admin-tables-sse.service';
import { TablesService } from '../../services/tables.service';
import { tablesOpenedBy } from '../../utils/my-tables.util';
import {
  buildDeliveryGroups,
  isDeliverableNow,
} from '../../utils/my-deliveries.util';
import {
  DELIVERIES_LIVE_WINDOW_MS,
  OCCUPIED_FULL_READ_MS,
  OCCUPIED_REFRESH_MS,
  TablesFloorPageComponent,
} from './tables-floor-page.component';
import { KitchenTicketsService } from '../../../kds/services/kitchen-tickets.service';
import { KdsSseService } from '../../../kds/services/kds-sse.service';
import { KitchenTicketPrintService } from '../../../kds/services/kitchen-ticket-print.service';
import { DialogService } from '../../../../../../../shared/components';

const USER_ID = 7;

function table(id: number, openedBy?: number | null): Table {
  return {
    id,
    store_id: 1,
    name: `Mesa ${id}`,
    zone: null,
    capacity: 4,
    status: 'available',
    pos_x: null,
    pos_y: null,
    created_at: '',
    updated_at: '',
    effective_status: openedBy === undefined ? 'available' : 'occupied',
    active_session:
      openedBy === undefined
        ? null
        : {
            id: id * 10,
            order_id: id * 100,
            opened_by: openedBy,
            waiter: null,
            opened_at: '',
            closed_at: null,
            guest_count: null,
          },
  };
}

// 1 libre, 2 mía, 3 de otro mesero, 4 abierta por el cliente desde el QR.
const FLOOR = [table(1), table(2, USER_ID), table(3, 99), table(4, null)];

// ── Fixtures de «Mis entregas» (QUI-1304) ────────────────────────────────
function kitchenRow(
  status: KitchenTicketItemRef['status'],
  opts: { ticketId?: number; firedAt?: string; deliveryOnly?: boolean; station?: string } = {},
): KitchenTicketItemRef {
  const ticketId = opts.ticketId ?? 51;
  return {
    id: ticketId * 10,
    status,
    kitchen_ticket_id: ticketId,
    is_delivery_only: opts.deliveryOnly ?? false,
    kitchen_ticket: {
      id: ticketId,
      status,
      daily_number: ticketId - 49,
      fired_at: opts.firedAt ?? '2026-12-19T12:10:00.000Z',
      station_name: opts.station ?? 'Cocina',
    },
  };
}

function line(id: number, patch: Partial<TableSessionOrderItem> = {}): TableSessionOrderItem {
  return {
    id,
    product_id: id,
    product_variant_id: null,
    variant_label: null,
    product_name: `Producto ${id}`,
    quantity: 1,
    unit_price: 1000,
    total_price: 1000,
    inventory_consumed_at_fire: false,
    is_takeaway: false,
    delivered_at: null,
    delivered_by_user_id: null,
    cancelled_at: null,
    cancellation_reason: null,
    cancellation_type: null,
    item_type: 'physical',
    kitchen_ticket_items: [],
    created_at: '2026-12-19T11:00:00.000Z',
    ...patch,
  };
}

function session(
  id: number,
  items: TableSessionOrderItem[],
  patch: Partial<TableSession> = {},
): TableSession {
  return {
    id,
    store_id: 1,
    table_id: id / 10,
    order_id: id * 10,
    opened_by: USER_ID,
    opened_at: '2026-12-19T10:00:00.000Z',
    closed_at: null,
    guest_count: 2,
    table: { id: id / 10, name: `Mesa ${id / 10}`, zone: null, status: 'occupied' },
    order: {
      id: id * 10,
      state: 'draft',
      grand_total: 0,
      subtotal_amount: 0,
      tax_amount: 0,
      discount_amount: 0,
      customer: null,
      customer_alias: null,
      order_items: items,
    },
    ...patch,
  };
}

/** Cuenta de mi mesa 2 (sesión 20): dos cosas entregables y tres que no. */
const MY_SESSION = session(20, [
  line(201, { item_type: 'prepared', kitchen_ticket_items: [kitchenRow('ready')] }),
  line(202, { item_type: 'prepared', kitchen_ticket_items: [kitchenRow('in_preparation')] }),
  line(203, { item_type: 'physical', created_at: '2026-12-19T12:05:00.000Z' }),
  line(204, { item_type: 'prepared', kitchen_ticket_items: [kitchenRow('pending', { ticketId: 52 })] }),
  line(205, { delivered_at: '2026-12-19T12:20:00.000Z' }),
]);

describe('tablesOpenedBy', () => {
  it('deja solo las mesas que abrió el usuario', () => {
    expect(tablesOpenedBy(FLOOR, USER_ID).map((t) => t.id)).toEqual([2]);
  });

  it('acepta el id como texto y no devuelve nada sin usuario', () => {
    expect(tablesOpenedBy(FLOOR, '7').map((t) => t.id)).toEqual([2]);
    expect(tablesOpenedBy(FLOOR, null)).toEqual([]);
  });
});

describe('my-deliveries.util · QUI-1304 (solo lo entregable)', () => {
  it('un plato listo en cocina se puede entregar', () => {
    expect(
      isDeliverableNow(line(1, { item_type: 'prepared', kitchen_ticket_items: [kitchenRow('ready')] })),
    ).toBeTrue();
  });

  it('un plato pendiente, en preparación, vencido o sin enviar NO aparece', () => {
    for (const status of ['pending', 'in_preparation', 'expired'] as const) {
      expect(
        isDeliverableNow(line(1, { item_type: 'prepared', kitchen_ticket_items: [kitchenRow(status)] })),
      ).withContext(status).toBeFalse();
    }
    expect(isDeliverableNow(line(1, { item_type: 'prepared', kitchen_ticket_items: [] }))).toBeFalse();
  });

  it('una bebida sin KDS aparece de una vez; con KDS, cuando la barra la marca lista (QUI-1366)', () => {
    expect(isDeliverableNow(line(2, { item_type: 'physical' }))).toBeTrue();
    expect(
      isDeliverableNow(
        line(2, { item_type: 'physical', kitchen_ticket_items: [kitchenRow('ready', { deliveryOnly: true })] }),
      ),
    ).toBeTrue();
    const waiting = line(2, {
      item_type: 'physical',
      kitchen_ticket_items: [kitchenRow('pending', { deliveryOnly: true, station: 'Barra' })],
    });
    expect(isDeliverableNow(waiting)).toBeFalse();
    // «Entregar todo» usa estos grupos: tampoco la incluye.
    expect(buildDeliveryGroups([session(30, [waiting])])).toEqual([]);
  });

  it('lo ya entregado o cancelado nunca se ofrece otra vez', () => {
    expect(isDeliverableNow(line(3, { delivered_at: '2026-12-19T12:30:00.000Z' }))).toBeFalse();
    expect(
      isDeliverableNow(line(3, { item_type: 'prepared', kitchen_ticket_items: [kitchenRow('delivered')] })),
    ).toBeFalse();
    expect(isDeliverableNow(line(3, { cancelled_at: '2026-12-19T12:30:00.000Z' }))).toBeFalse();
  });

  it('agrupa por ticket con mesa, persona, estación e ítems, lo más antiguo primero', () => {
    const withExtras = session(10, [
      line(11, {
        item_type: 'prepared',
        variant_label: 'Grande',
        notes: 'sin cebolla',
        order_item_options: [{ option_id: 1, group_name: 'Salsas', option_name: 'Ajo', note: null }],
        kitchen_ticket_items: [kitchenRow('ready', { station: 'Barra' })],
      }),
    ]);
    withExtras.order!.customer_alias = 'Ana';

    const groups = buildDeliveryGroups([MY_SESSION, withExtras]);

    // 203 (12:05, sin cocina) antes que los tickets disparados a las 12:10.
    expect(groups.map((g) => g.key)).toEqual(['20:direct', '10:51', '20:51']);
    expect(groups[0]).toEqual(
      jasmine.objectContaining({ tableName: 'Mesa 2', station: 'Directo', ticketNumber: null }),
    );
    expect(groups[0].lines.map((l) => l.orderItemId)).toEqual([203]);
    expect(groups[2].lines.map((l) => l.orderItemId)).toEqual([201]);
    expect(groups[1]).toEqual(
      jasmine.objectContaining({ tableName: 'Mesa 1', personLabel: 'Ana', station: 'Barra', ticketNumber: 2 }),
    );
    expect(groups[1].lines[0]).toEqual(
      jasmine.objectContaining({ variantLabel: 'Grande', notes: 'sin cebolla', addons: ['Ajo'] }),
    );
  });

  it('con cocina física, un plato enviado a cocina aparece aunque nadie lo marque listo', () => {
    const physical = { physicalKitchen: true };
    for (const status of ['pending', 'in_preparation', 'ready'] as const) {
      expect(
        isDeliverableNow(
          line(1, { item_type: 'prepared', kitchen_ticket_items: [kitchenRow(status)] }),
          physical,
        ),
      ).withContext(status).toBeTrue();
    }
    // Sin enviar a cocina, vencido, entregado o cancelado sigue fuera.
    expect(isDeliverableNow(line(1, { item_type: 'prepared' }), physical)).toBeFalse();
    for (const status of ['expired', 'delivered', 'cancelled'] as const) {
      expect(
        isDeliverableNow(
          line(1, { item_type: 'prepared', kitchen_ticket_items: [kitchenRow(status)] }),
          physical,
        ),
      ).withContext(status).toBeFalse();
    }
    // La bebida se comporta igual que con cocina virtual.
    expect(isDeliverableNow(line(2, { item_type: 'physical' }), physical)).toBeTrue();
    // Mi mesa 2: el plato listo, el en preparación, el pendiente y la bebida.
    expect(
      buildDeliveryGroups([MY_SESSION], physical)
        .flatMap((g) => g.lines.map((l) => l.orderItemId))
        .sort(),
    ).toEqual([201, 202, 203, 204]);
  });

  it('sin nada entregable, o con la sesión cerrada, la lista queda vacía', () => {
    expect(
      buildDeliveryGroups([
        session(30, [line(1, { item_type: 'prepared', kitchen_ticket_items: [kitchenRow('pending')] })]),
      ]),
    ).toEqual([]);
    expect(buildDeliveryGroups([session(40, [line(1)], { closed_at: '2026-12-19T13:00:00.000Z' })])).toEqual([]);
  });
});

describe('TablesFloorPageComponent · Mis mesas y Mis entregas', () => {
  let fixture: ComponentFixture<TablesFloorPageComponent>;
  const floorTables = signal<Table[]>([]);
  let tablesService: {
    floorTables: typeof floorTables;
    getFloorMap: (ids?: number[] | null) => Observable<Table[]>;
    isReadingFloor: () => boolean;
    getSession: jasmine.Spy;
    markItemDelivered: jasmine.Spy;
    openSession: () => Observable<TableSession>;
    releaseTable: jasmine.Spy;
  };
  let releaseTable: jasmine.Spy;
  const permissions = signal<string[]>([]);
  let kdsMarkDelivered: jasmine.Spy;
  let toast: { success: jasmine.Spy; error: jasmine.Spy; warning: jasmine.Spy };
  let confirm: jasmine.Spy;
  // Eventos en vivo: stream de mesas y stream del KDS.
  const tablesLastEvent = signal<{
    type: string;
    data: Record<string, unknown>;
    seq?: number;
  } | null>(null);
  const connectionState = signal('connected');
  const kdsLastEvent = signal<{
    type: string;
    ts: number;
    ticket?: { id: number; order_id: number };
  } | null>(null);
  let kdsConnect: jasmine.Spy;
  const physicalKitchen = signal(false);

  const flush = () => new Promise<void>((resolve) => setTimeout(resolve));

  beforeEach(async () => {
    localStorage.clear();
    floorTables.set(FLOOR);
    tablesLastEvent.set(null);
    connectionState.set('connected');
    kdsLastEvent.set(null);
    physicalKitchen.set(false);
    kdsConnect = jasmine.createSpy('kdsConnect');
    releaseTable = jasmine.createSpy('releaseTable').and.callFake(() => of(FLOOR[0]));
    tablesService = {
      floorTables,
      getFloorMap: () => of(floorTables()),
      isReadingFloor: () => false,
      openSession: () => of(MY_SESSION),
      releaseTable,
      getSession: jasmine.createSpy('getSession').and.callFake(() => of(MY_SESSION)),
      markItemDelivered: jasmine
        .createSpy('markItemDelivered')
        .and.callFake((_sessionId: number, itemId: number) =>
          of({
            ...MY_SESSION,
            order: {
              ...MY_SESSION.order!,
              order_items: MY_SESSION.order!.order_items.map((it) =>
                it.id === itemId ? { ...it, delivered_at: '2026-12-19T12:30:00.000Z' } : it,
              ),
            },
          }),
        ),
    };
    // El endpoint del KDS rechaza a una mesera que no es dueña de la estación.
    kdsMarkDelivered = jasmine
      .createSpy('kdsMarkDelivered')
      .and.returnValue(throwError(() => ({ code: 'KDS_STATION_LOCKED' })));
    toast = {
      success: jasmine.createSpy('success'),
      error: jasmine.createSpy('error'),
      warning: jasmine.createSpy('warning'),
    };
    permissions.set(['store:table_sessions:read', 'store:table_sessions:create', 'store:tables:update']);
    confirm = jasmine.createSpy('confirm').and.returnValue(Promise.resolve(true));
    await TestBed.configureTestingModule({
      imports: [TablesFloorPageComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        // Mesera sin privilegios de administración (como la del reporte).
        { provide: AuthFacade, useValue: { user: signal({ id: USER_ID, roles: ['waiter'] }), userPermissions: permissions, userRoles: signal(['waiter']) } },
        { provide: ToastService, useValue: toast },
        {
          provide: KitchenTicketsService,
          useValue: {
            getSnapshot: () =>
              of({
                tickets: [
                  {
                    id: 51,
                    store_id: 1,
                    order_id: 200,
                    table_id: 2,
                    status: 'ready',
                    fired_at: '2026-12-19T12:10:00.000Z',
                    items: [],
                  },
                ],
                total: 1,
                server_ts: 0,
                window_minutes: 720,
              }),
            markDelivered: kdsMarkDelivered,
          },
        },
        { provide: DialogService, useValue: { confirm } },
        { provide: TablesService, useValue: tablesService },
        {
          provide: AdminTablesSseService,
          useValue: {
            tablesLive: signal(new Map()),
            connectionState,
            mode: signal('sse'),
            waiterCall: signal(null),
            lastEvent: tablesLastEvent,
            paidSessionIds: signal(new Set()),
            snapshotCount: signal(0),
            connect: () => undefined,
            disconnect: () => undefined,
            currentSeq: () => 0,
            accountChangeSeq: () => 0,
          },
        },
        { provide: KdsSseService, useValue: { lastEvent: kdsLastEvent, connect: kdsConnect } },
        { provide: KitchenTicketPrintService, useValue: { isPhysicalKitchen: physicalKitchen } },
      ],
    })
      // Solo interesa la lógica: los modales traen dependencias propias.
      .overrideComponent(TablesFloorPageComponent, {
        set: { template: '', imports: [] },
      })
      .compileComponents();
    fixture = TestBed.createComponent(TablesFloorPageComponent);
    await fixture.whenStable();
  });

  it('empieza en «Todas» y cuenta las mías en la pestaña', () => {
    const page = fixture.componentInstance;
    expect(page.visibleTables().length).toBe(4);
    expect(page.headerTabs().map((t) => t.label)).toEqual([
      'Todas',
      'Mis mesas (1)',
      'Mis entregas',
      'Ocupadas (3)',
    ]);
  });

  it('«Mis mesas» muestra solo las mías y se actualiza con el mapa', () => {
    const page = fixture.componentInstance;
    page.onTabChanged('mine');
    expect(page.visibleTables().map((t) => t.id)).toEqual([2]);

    floorTables.set([...FLOOR, table(5, USER_ID)]);
    expect(page.visibleTables().map((t) => t.id)).toEqual([2, 5]);
  });

  describe('menú «⋯» (QUI-1389)', () => {
    let page: TablesFloorPageComponent;
    let navigate: jasmine.Spy;
    let reload: jasmine.Spy;
    const anchor = document.createElement('button');
    const openOn = (t: Table) => page.openTableActions({ table: t, anchor });

    beforeEach(() => {
      page = fixture.componentInstance;
      navigate = spyOn(TestBed.inject(Router), 'navigate');
      reload = spyOn(tablesService, 'getFloorMap').and.callThrough();
    });

    it('una mesa con cuenta abre el menú de la cuenta, sin entrar a ella', () => {
      openOn(FLOOR[2]);
      expect(page.accountMenus().map((m) => m.table.id)).toEqual([3]);
      expect(page.stateMenu()).toBeNull();
      openOn(FLOOR[1]);
      expect(page.accountMenus().map((m) => m.table.id)).toEqual([2]);
      page.closeAccountMenu(page.accountMenus()[0].key);
      expect(page.accountMenus()).toEqual([]);
      expect(navigate).not.toHaveBeenCalled();
    });

    it('tocar una mesa libre abre la ventana, con o sin permiso; al abrirla entra a la cuenta (T144)', () => {
      permissions.set([]);
      page.onTableClick(FLOOR[0]);
      expect(page.isOpenModalOpen()).toBeTrue();
      page.onCloseModal();
      permissions.set(['store:table_sessions:create']);
      page.onTableClick(FLOOR[0]);
      expect(page.isOpenModalOpen()).toBeTrue();
      expect(page.selectedTable()?.id).toBe(1);
      expect(page.stateMenu()).toBeNull();
      page.onOpenSession({ table_id: 1 } as never);
      expect(navigate).toHaveBeenCalledOnceWith(['/admin/restaurant-ops/tables/session', 20]);
    });

    it('«Dejar libre» marca disponible la mesa en limpieza', () => {
      const dirty: Table = { ...table(8), status: 'cleaning', effective_status: 'cleaning' };
      floorTables.set([...FLOOR, dirty]);
      openOn(dirty);
      expect(page.stateActions().map((a) => a.id)).toEqual(['release']);
      page.onStateAction('release');
      expect(releaseTable).toHaveBeenCalledOnceWith(8, null);
      expect(toast.success).toHaveBeenCalledWith('Mesa 8 disponible');
      expect(reload).toHaveBeenCalledTimes(1);
    });

    it('reservada sin reserva ofrece «Dejar libre»; tocar la mesa sigue permitiendo cambiar su estado', () => {
      const held: Table = { ...table(8), status: 'reserved', effective_status: 'reserved' };
      floorTables.set([...FLOOR, held]);
      openOn(held);
      expect(page.stateActions().map((a) => a.label)).toEqual(['Dejar libre']);
      page.onStateAction('release');
      expect(releaseTable).toHaveBeenCalledOnceWith(8, null);
      page.onTableClick(held);
      expect(page.isQuickStatusOpen()).toBeTrue();
    });

    it('si otra persona abrió la mesa con el menú abierto, avisa y no actúa', () => {
      const dirty: Table = { ...table(8), status: 'cleaning', effective_status: 'cleaning' };
      floorTables.set([...FLOOR, dirty]);
      openOn(dirty);
      floorTables.set([...FLOOR, table(8, 99)]);
      page.onStateAction('release');
      expect(releaseTable).not.toHaveBeenCalled();
      expect(toast.warning).toHaveBeenCalledTimes(1);
    });

    it('«⋯» sale solo donde la persona tiene algo que hacer', () => {
      // Leer las cuentas sin poder hacer nada en ellas no muestra el botón.
      expect([...page.actionTableIds()]).toEqual([]);
      permissions.update((current) => [...current, 'store:orders:read']);
      expect([...page.actionTableIds()]).toEqual([2, 3, 4]);
      permissions.set([]);
      expect(page.actionTableIds().size).toBe(0);
    });
  });

  it('recuerda la pestaña al volver a entrar', () => {
    fixture.componentInstance.onTabChanged('mine');
    const again = TestBed.createComponent(TablesFloorPageComponent);
    expect(again.componentInstance.view()).toBe('mine');
  });

  it('«Mis entregas» lee solo las cuentas de mis mesas y cuenta lo entregable', async () => {
    const page = fixture.componentInstance;
    page.onTabChanged('deliveries');
    await flush();

    expect(tablesService.getSession).toHaveBeenCalledTimes(1);
    expect(tablesService.getSession).toHaveBeenCalledWith(20);
    expect(page.headerTabs()[2].label).toBe('Mis entregas (2)');
  });

  it('una mesera no administradora entrega todo por la cuenta de la mesa, nunca por el KDS', async () => {
    const page = fixture.componentInstance;
    page.onTabChanged('deliveries');
    await flush();

    page.onHeaderAction('deliver-all');
    await flush();

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(kdsMarkDelivered).not.toHaveBeenCalled();
    // Solo lo entregable: la bebida (203) y el plato listo (201), lo más antiguo primero.
    expect(tablesService.markItemDelivered.calls.allArgs()).toEqual([
      [20, 203],
      [20, 201],
    ]);
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith('2 entregas registradas');
  });

  it('si el backend rechaza la entrega, muestra su motivo y no un error genérico', async () => {
    tablesService.markItemDelivered.and.returnValue(
      throwError(() => 'Hamburguesa aún está en preparación en cocina'),
    );
    const page = fixture.componentInstance;
    page.onTabChanged('deliveries');
    await flush();

    page.onHeaderAction('deliver-all');
    await flush();

    expect(toast.error).toHaveBeenCalledWith(
      'No se pudieron entregar 2 ítems: Hamburguesa aún está en preparación en cocina',
    );
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('«Entregar todo» no hace nada si se cancela la confirmación', async () => {
    confirm.and.returnValue(Promise.resolve(false));
    const page = fixture.componentInstance;
    page.onTabChanged('deliveries');
    await flush();

    page.onHeaderAction('deliver-all');
    await flush();

    expect(tablesService.markItemDelivered).not.toHaveBeenCalled();
    expect(kdsMarkDelivered).not.toHaveBeenCalled();
  });

  it('con cocina física, la pestaña cuenta los platos enviados a cocina', async () => {
    physicalKitchen.set(true);
    const page = fixture.componentInstance;
    page.onTabChanged('deliveries');
    await flush();

    // 201 listo, 202 en preparación, 204 pendiente y la bebida 203.
    expect(page.headerTabs()[2].label).toBe('Mis entregas (4)');
  });

  describe('en vivo', () => {
    /** Cuenta de la mesa 2 tras marcar cocina el plato 202 como listo. */
    const AFTER_READY = session(20, [
      ...MY_SESSION.order!.order_items.filter((it) => it.id !== 202),
      line(202, { item_type: 'prepared', kitchen_ticket_items: [kitchenRow('ready')] }),
    ]);

    afterEach(() => jasmine.clock().uninstall());

    it('en «Mis entregas», una ráfaga de eventos de cocina y mesas relee la lista una sola vez', async () => {
      const page = fixture.componentInstance;
      page.onTabChanged('deliveries');
      await flush();
      expect(kdsConnect).toHaveBeenCalled();
      expect(tablesService.getSession).toHaveBeenCalledTimes(1);

      tablesService.getSession.and.returnValue(of(AFTER_READY));
      jasmine.clock().install();
      jasmine.clock().mockDate(new Date('2026-12-19T12:40:00.000Z'));
      kdsLastEvent.set({ type: 'ticket.ready', ts: 1 });
      TestBed.tick();
      tablesLastEvent.set({ type: 'item_added', data: { session_id: 20 } });
      TestBed.tick();
      kdsLastEvent.set({ type: 'ticket.updated', ts: 2 });
      TestBed.tick();

      jasmine.clock().tick(DELIVERIES_LIVE_WINDOW_MS - 100);
      expect(tablesService.getSession).toHaveBeenCalledTimes(1);

      jasmine.clock().tick(200);
      expect(tablesService.getSession).toHaveBeenCalledTimes(2);
      // Recarga silenciosa: sin «Cargando» ni avisos, y el plato listo aparece.
      expect(page.deliveriesLoading()).toBeFalse();
      expect(toast.warning).not.toHaveBeenCalled();
      expect(page.headerTabs()[2].label).toBe('Mis entregas (3)');
    });

    it('en otra vista, o con eventos que no cambian entregas, no relee', async () => {
      const page = fixture.componentInstance;
      jasmine.clock().install();
      jasmine.clock().mockDate(new Date('2026-12-19T12:40:00.000Z'));

      // Vista «Todas»: el evento de cocina no dispara lecturas.
      kdsLastEvent.set({ type: 'ticket.ready', ts: 1 });
      TestBed.tick();
      jasmine.clock().tick(DELIVERIES_LIVE_WINDOW_MS + 100);
      expect(tablesService.getSession).not.toHaveBeenCalled();

      page.onTabChanged('deliveries');
      expect(tablesService.getSession).toHaveBeenCalledTimes(1);

      // Un llamado al mesero o un snapshot del KDS no cambian lo entregable.
      tablesLastEvent.set({ type: 'table_call_waiter', data: { table_id: 2 } });
      TestBed.tick();
      kdsLastEvent.set({ type: 'snapshot', ts: 2 });
      TestBed.tick();
      jasmine.clock().tick(DELIVERIES_LIVE_WINDOW_MS + 100);
      expect(tablesService.getSession).toHaveBeenCalledTimes(1);
    });

    it('si la relectura en vivo falla, conserva la lista y no avisa', async () => {
      const page = fixture.componentInstance;
      page.onTabChanged('deliveries');
      await flush();
      expect(page.headerTabs()[2].label).toBe('Mis entregas (2)');

      tablesService.getSession.and.returnValue(throwError(() => 'sin red'));
      jasmine.clock().install();
      jasmine.clock().mockDate(new Date('2026-12-19T12:40:00.000Z'));
      tablesLastEvent.set({ type: 'kitchen.ready', data: { session_id: 20 } });
      TestBed.tick();
      jasmine.clock().tick(DELIVERIES_LIVE_WINDOW_MS + 100);

      expect(tablesService.getSession).toHaveBeenCalledTimes(2);
      expect(page.headerTabs()[2].label).toBe('Mis entregas (2)');
      expect(page.deliveriesError()).toBeNull();
      expect(toast.warning).not.toHaveBeenCalled();
    });

    it('solo los eventos de mis mesas releen: los de la mesa de otro mesero no', async () => {
      const page = fixture.componentInstance;
      page.onTabChanged('deliveries');
      await flush();
      expect(tablesService.getSession).toHaveBeenCalledTimes(1);
      jasmine.clock().install();
      jasmine.clock().mockDate(new Date('2026-12-19T12:40:00.000Z'));
      const settle = () => {
        TestBed.tick();
        jasmine.clock().tick(DELIVERIES_LIVE_WINDOW_MS + 100);
      };

      // Mesa 3 (sesión 30, orden 300) es de otro mesero: nada se relee.
      tablesLastEvent.set({ type: 'item_added', data: { table_session_id: 30 } });
      settle();
      kdsLastEvent.set({ type: 'ticket.ready', ts: 1, ticket: { id: 61, order_id: 300 } });
      settle();
      tablesLastEvent.set({ type: 'session_closed', data: { table_session_id: 30 } });
      settle();
      tablesLastEvent.set({ type: 'session_opened', data: { session_id: 50, opened_by: 99 } });
      settle();
      expect(tablesService.getSession).toHaveBeenCalledTimes(1);

      // El plato listo de MI mesa 2 (orden 200) sí relee.
      kdsLastEvent.set({ type: 'ticket.ready', ts: 2, ticket: { id: 51, order_id: 200 } });
      settle();
      expect(tablesService.getSession).toHaveBeenCalledTimes(2);

      // Una mesa que abrí yo también.
      tablesLastEvent.set({ type: 'session_opened', data: { session_id: 50, opened_by: USER_ID } });
      settle();
      expect(tablesService.getSession).toHaveBeenCalledTimes(3);
    });

    it('QUI-1396: con dos mesas mías, el aviso de una no vuelve a pedir la cuenta de la otra', async () => {
      floorTables.set([table(2, USER_ID), table(5, USER_ID)]);
      tablesService.getSession.and.callFake((id: number) => of(id === 20 ? MY_SESSION : session(50, [line(501)])));
      const page = fixture.componentInstance;
      page.onTabChanged('deliveries');
      await flush();
      expect(tablesService.getSession.calls.allArgs()).toEqual([[20], [50]]);
      jasmine.clock().install();
      jasmine.clock().mockDate(new Date('2026-12-19T12:40:00.000Z'));
      tablesLastEvent.set({ type: 'item_added', data: { table_session_id: 50 } });
      TestBed.tick();
      jasmine.clock().tick(DELIVERIES_LIVE_WINDOW_MS + 100);
      expect(tablesService.getSession.calls.allArgs()).toEqual([[20], [50], [50]]);
      expect(page.deliverySessions().map((s) => s.id)).toEqual([20, 50]);
    });

    it('con eventos seguidos relee en cada ventana, sin esperar a que haya silencio', async () => {
      const page = fixture.componentInstance;
      page.onTabChanged('deliveries');
      await flush();
      jasmine.clock().install();
      jasmine.clock().mockDate(new Date('2026-12-19T12:40:00.000Z'));

      // Hora pico: un evento de mi mesa cada 0,6 s.
      kdsLastEvent.set({ type: 'ticket.started', ts: 1, ticket: { id: 51, order_id: 200 } });
      TestBed.tick();
      jasmine.clock().tick(600);
      kdsLastEvent.set({ type: 'ticket.ready', ts: 2, ticket: { id: 51, order_id: 200 } });
      TestBed.tick();
      jasmine.clock().tick(600);

      // A los 1,2 s ya se releyó una vez, aunque los eventos no pararon.
      expect(tablesService.getSession).toHaveBeenCalledTimes(2);
    });
  });

  describe('«Ocupadas» (QUI-1326)', () => {
    afterEach(() => jasmine.clock().uninstall());

    it('recuerda la pestaña, conecta la cocina y la cuenta sigue al plano', () => {
      fixture.componentInstance.onTabChanged('occupied');
      const page = TestBed.createComponent(TablesFloorPageComponent).componentInstance;
      expect(page.view()).toBe('occupied');
      expect(kdsConnect).toHaveBeenCalled();

      floorTables.set([table(1), table(2, USER_ID)]);
      expect(page.headerTabs()[3].label).toBe('Ocupadas (1)');
    });

    it('tocar una mesa abre su cuenta', () => {
      const navigate = spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
      fixture.componentInstance.onTableClick(FLOOR[1]);
      expect(navigate).toHaveBeenCalledOnceWith(['/admin/restaurant-ops/tables/session', 20]);
    });

    it('relee las cuentas en silencio con productos, cocina y pagos, también en el plano; en «Mis entregas» no', () => {
      jasmine.clock().install();
      jasmine.clock().mockDate(new Date('2026-12-20T12:00:00.000Z'));
      const read = spyOn(tablesService, 'getFloorMap').and.callThrough();
      const page = fixture.componentInstance;
      const settle = () => {
        TestBed.tick();
        jasmine.clock().tick(DELIVERIES_LIVE_WINDOW_MS + 100);
      };

      page.onTabChanged('deliveries');
      tablesLastEvent.set({ type: 'item_added', data: { session_id: 30 } });
      settle();
      expect(read).not.toHaveBeenCalled();

      // El plano vuelve con las cuentas al día y sigue los eventos (QUI-1388).
      page.onTabChanged('all');
      expect(read).toHaveBeenCalledTimes(1);
      tablesLastEvent.set({ type: 'item_added', data: { session_id: 30 } });
      settle();
      expect(read).toHaveBeenCalledTimes(2);
      read.calls.reset();

      page.onTabChanged('occupied');
      expect(read).toHaveBeenCalledTimes(1);

      // Una ráfaga se junta en una sola lectura.
      tablesLastEvent.set({ type: 'item_added', data: { session_id: 30 } });
      TestBed.tick();
      kdsLastEvent.set({ type: 'ticket.ready', ts: 1 });
      settle();
      expect(read).toHaveBeenCalledTimes(2);

      tablesLastEvent.set({ type: 'session_paid', data: { session_id: 30 } });
      settle();
      expect(read).toHaveBeenCalledTimes(3);
      expect(page.isLoading()).toBeFalse();
    });

    it('QUI-1396: cada aviso relee solo su mesa; una venta sin mesa, ninguna; si se saltó un aviso, todas', () => {
      jasmine.clock().install();
      jasmine.clock().mockDate(new Date('2026-12-20T12:00:00.000Z'));
      fixture.componentInstance.onTabChanged('occupied');
      const read = spyOn(tablesService, 'getFloorMap').and.callThrough();
      const send = (type: string, data: Record<string, unknown>, seq?: number) => {
        tablesLastEvent.set({ type, data, seq });
        TestBed.tick();
      };
      const settle = () => jasmine.clock().tick(DELIVERIES_LIVE_WINDOW_MS + 100);

      send('order.list_updated', { order_id: 200 }, 1);
      kdsLastEvent.set({ type: 'ticket.ready', ts: 1, ticket: { id: 1, order_id: 300 } });
      TestBed.tick();
      settle();
      expect(read).toHaveBeenCalledOnceWith([2, 3]);

      send('order.list_updated', { order_id: 9999 }, 2);
      settle();
      expect(read).toHaveBeenCalledTimes(1);

      send('item_added', { session_id: 20 }, 4); // el 3 nunca se vio
      settle();
      expect(read.calls.mostRecent().args).toEqual([null]);
      expect(read).toHaveBeenCalledTimes(2);

      // El salto basta: el aviso visible no es de los que mueven cuentas.
      send('table_call_waiter', { table_id: 1 }, 6);
      settle();
      expect(read).toHaveBeenCalledTimes(3);
      expect(read.calls.mostRecent().args).toEqual([null]);
      send('table_call_waiter', { table_id: 1 }, 7);
      settle();
      expect(read).toHaveBeenCalledTimes(3);
    });

    it('QUI-1396: si la lectura de una mesa falla, sale con la siguiente', () => {
      jasmine.clock().install();
      jasmine.clock().mockDate(new Date('2026-12-20T12:00:00.000Z'));
      fixture.componentInstance.onTabChanged('occupied');
      const read = spyOn(tablesService, 'getFloorMap').and.returnValues(
        throwError(() => 'sin red'),
        of(FLOOR),
      );
      for (const session_id of [20, 30]) {
        tablesLastEvent.set({ type: 'item_added', data: { session_id } });
        TestBed.tick();
        jasmine.clock().tick(DELIVERIES_LIVE_WINDOW_MS + 100);
      }
      expect(read.calls.allArgs()).toEqual([[[2]], [[2, 3]]]);
    });

    it('tras una acción del «⋯» relee todo el plano, aunque haya un aviso pendiente de otra mesa', () => {
      jasmine.clock().install();
      jasmine.clock().mockDate(new Date('2026-12-20T12:00:00.000Z'));
      fixture.componentInstance.onTabChanged('occupied');
      const read = spyOn(tablesService, 'getFloorMap').and.callThrough();
      tablesLastEvent.set({ type: 'item_added', data: { session_id: 30 } });
      TestBed.tick();
      fixture.componentInstance.refreshFloor();
      expect(read).toHaveBeenCalledOnceWith(null);
    });

    it('QUI-1396: con el stream conectado, el plano completo se relee una vez por minuto', () => {
      jasmine.clock().install();
      jasmine.clock().mockDate(new Date('2026-12-20T12:00:00.000Z'));
      localStorage.setItem(`vendix:tables-floor-view/v1:${USER_ID}`, 'occupied');
      connectionState.set('open');
      TestBed.createComponent(TablesFloorPageComponent);
      TestBed.tick();
      const read = spyOn(tablesService, 'getFloorMap').and.callThrough();
      jasmine.clock().tick(OCCUPIED_FULL_READ_MS - 100);
      expect(read).not.toHaveBeenCalled();
      jasmine.clock().tick(200);
      expect(read).toHaveBeenCalledOnceWith(null);
    });

    it('QUI-1396: aunque el servidor tarde en responder, la siguiente lectura completa también es al minuto', () => {
      jasmine.clock().install();
      jasmine.clock().mockDate(new Date('2026-12-20T12:00:00.000Z'));
      localStorage.setItem(`vendix:tables-floor-view/v1:${USER_ID}`, 'occupied');
      connectionState.set('open');
      const read = spyOn(tablesService, 'getFloorMap').and.callFake(() =>
        timer(60).pipe(map(() => FLOOR)),
      );
      TestBed.createComponent(TablesFloorPageComponent);
      TestBed.tick();
      jasmine.clock().tick(100);
      read.calls.reset();
      jasmine.clock().tick(3 * OCCUPIED_FULL_READ_MS);
      expect(read).toHaveBeenCalledTimes(3);
    });

    it('sin eventos, se relee sola a intervalos y un fallo no avisa ni vacía la lista', () => {
      jasmine.clock().install();
      jasmine.clock().mockDate(new Date('2026-12-20T12:00:00.000Z'));
      localStorage.setItem(`vendix:tables-floor-view/v1:${USER_ID}`, 'occupied');
      const page = TestBed.createComponent(TablesFloorPageComponent).componentInstance;
      TestBed.tick(); // Carga inicial del plano, antes de que falle la red.
      const read = spyOn(tablesService, 'getFloorMap').and.returnValue(throwError(() => 'sin red'));

      jasmine.clock().tick(OCCUPIED_REFRESH_MS + DELIVERIES_LIVE_WINDOW_MS + 100);
      expect(read).toHaveBeenCalledTimes(1);
      expect(page.occupiedCount()).toBe(3);
      expect(toast.error).not.toHaveBeenCalled();

      jasmine.clock().tick(OCCUPIED_REFRESH_MS);
      expect(read).toHaveBeenCalledTimes(2);
    });
  });

  describe('mientras carga el plano (vista guardada «Mis entregas»)', () => {
    let floor$: Subject<Table[]>;
    let page: TablesFloorPageComponent;

    beforeEach(async () => {
      localStorage.setItem(`vendix:tables-floor-view/v1:${USER_ID}`, 'deliveries');
      floor$ = new Subject<Table[]>();
      tablesService.getFloorMap = () => floor$;
      const again = TestBed.createComponent(TablesFloorPageComponent);
      page = again.componentInstance;
      await again.whenStable();
    });

    it('muestra la carga y no «No tienes nada listo» antes de tener el plano', () => {
      expect(page.view()).toBe('deliveries');
      expect(page.deliveriesView()).toBe('loading');
      expect(tablesService.getSession).not.toHaveBeenCalled();
    });

    it('si el plano falla, muestra el error con «Reintentar», que relee el plano y las entregas', async () => {
      floor$.error('sin red');
      expect(page.deliveriesView()).toBe('error');
      expect(page.deliveriesErrorText()).toBe('No se pudo cargar el mapa de mesas.');

      tablesService.getFloorMap = () => of(floorTables());
      page.retryDeliveries();
      await flush();

      expect(tablesService.getSession).toHaveBeenCalledWith(20);
      expect(page.deliveriesView()).toBe('list');
      expect(page.headerTabs()[2].label).toBe('Mis entregas (2)');
    });

    it('con el plano cargado y nada entregable, el vacío es real', async () => {
      tablesService.getSession.and.returnValue(of(session(20, [])));
      floor$.next(floorTables());
      await flush();

      expect(page.deliveriesView()).toBe('empty');
    });
  });
});
