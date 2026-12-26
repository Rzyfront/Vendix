import { Component, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Subject, of, throwError } from 'rxjs';
import type { Table } from '../../interfaces';
import { AdminTablesSseService, type AdminTablesLivePayload } from '../../services/admin-tables-sse.service';
import { TablesService } from '../../services/tables.service';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { STORE_TIMEZONE } from '../../../../../../../shared/services/store-timezone.token';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { NotificationsFacade } from '../../../../../../../core/store/notifications';
import { NotificationsDropdownComponent } from '../../../../../../../shared/components/notifications-dropdown/notifications-dropdown.component';
import {
  TableFloorMapComponent,
  type TablesRepositionedEvent,
} from './table-floor-map.component';
import { FLOOR_CARD, FLOOR_DRAW_SCALE } from './floor-map-motion.util';
import { PullToRefreshDirective } from '../../../../../../../shared/directives/pull-to-refresh.directive';

/** Moneda sin HTTP y hora de Bogotá. */
const DATA_PROVIDERS = [
  {
    provide: CurrencyFormatService,
    useValue: { format: (value: number) => `$${Number(value).toLocaleString('de-DE')}` },
  },
  { provide: STORE_TIMEZONE, useValue: () => 'America/Bogota' },
];

const table = (id: number, pos_x: number | null, pos_y: number | null): Table => ({
  id,
  store_id: 1,
  name: `Mesa ${id}`,
  zone: null,
  capacity: 4,
  status: 'available',
  pos_x,
  pos_y,
  created_at: '2026-09-23T00:00:00.000Z',
  updated_at: '2026-09-23T00:00:00.000Z',
});

describe('TableFloorMapComponent auto-layout', () => {
  let fixture: ComponentFixture<TableFloorMapComponent>;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [TableFloorMapComponent],
      providers: [
        provideZonelessChangeDetection(),
        ...DATA_PROVIDERS,
        { provide: AdminTablesSseService, useValue: { paidSessionIds: signal(new Set()) } },
        { provide: TablesService, useValue: jasmine.createSpyObj('TablesService', ['releaseTable']) },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
        { provide: AuthFacade, useValue: { userPermissions: signal<string[]>([]) } },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(TableFloorMapComponent);
  });

  afterEach(() => fixture.destroy());

  it('keeps explicit (0,0) and places a null-position table clear of it even when listed first', () => {
    fixture.componentRef.setInput('tables', [table(15, null, null), table(2, 0, 0)]);
    fixture.detectChanges();

    expect(fixture.componentInstance.cells().map(({ table: item, x, y }) => [item.id, x, y]))
      .toEqual([[15, 174, 0], [2, 0, 0]]);

    const [unpositioned, explicit] = fixture.nativeElement.querySelectorAll('.table-cell') as NodeListOf<HTMLElement>;
    const unpositionedRect = unpositioned.getBoundingClientRect();
    const explicitRect = explicit.getBoundingClientRect();
    expect(unpositionedRect.left).toBeGreaterThanOrEqual(explicitRect.right);

    const clicked = jasmine.createSpy('tableClicked');
    fixture.componentInstance.tableClicked.subscribe(clicked);
    unpositioned.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1 }));
    unpositioned.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 1 }));
    expect(clicked).toHaveBeenCalledOnceWith(jasmine.objectContaining({ id: 15 }));
  });

  it('el «⋯» pide el menú sin abrir la cuenta ni mover el plano (QUI-1389)', () => {
    const map = fixture.componentInstance;
    fixture.componentRef.setInput('tables', [table(1, 0, 0), table(2, 200, 0)]);
    fixture.componentRef.setInput('actionTableIds', new Set([1]));
    fixture.detectChanges();
    const buttons = fixture.nativeElement.querySelectorAll('.cell-actions') as NodeListOf<HTMLElement>;
    expect(Array.from(buttons).map((b) => b.getAttribute('aria-label'))).toEqual(['Opciones de Mesa 1']);

    const clicked = jasmine.createSpy('tableClicked');
    const actions = jasmine.createSpy('tableActions');
    map.tableClicked.subscribe(clicked);
    map.tableActions.subscribe(actions);
    const pan = [map.panX(), map.panY()];
    const pointer = (type: string, clientX: number) =>
      buttons[0].dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerId: 1, clientX }));
    pointer('pointerdown', 10);
    pointer('pointermove', 90);
    pointer('pointerup', 90);
    buttons[0].click();
    expect(clicked).not.toHaveBeenCalled();
    expect([map.panX(), map.panY()]).toEqual(pan);
    expect(actions).toHaveBeenCalledOnceWith({ table: jasmine.objectContaining({ id: 1 }), anchor: buttons[0] });
  });

  it('al volver de «Ver orden» queda donde estaba, una sola vez (QUI-1389)', () => {
    const mount = () => {
      fixture.componentRef.setInput('tables', [table(1, 0, 0), table(2, 200, 0)]);
      fixture.detectChanges();
      const map = fixture.componentInstance;
      return [map.zoom(), map.panX(), map.panY()];
    };
    const framed = mount();
    const map = fixture.componentInstance;
    map.zoom.set(1.7);
    map.panX.set(-33);
    map.panY.set(12);
    map.rememberView();
    fixture.destroy();
    fixture = TestBed.createComponent(TableFloorMapComponent);
    expect(mount()).toEqual([1.7, -33, 12]);
    fixture.destroy();
    fixture = TestBed.createComponent(TableFloorMapComponent);
    expect(mount()).toEqual(framed);
  });

  it('en la edición del plano no hay «⋯» (QUI-1389)', () => {
    fixture.componentRef.setInput('tables', [table(1, 0, 0)]);
    fixture.componentRef.setInput('actionTableIds', new Set([1]));
    fixture.componentRef.setInput('editable', true);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.cell-actions')).toBeNull();
  });

  it('places multiple null-position tables in distinct grid slots with a gap', () => {
    fixture.componentRef.setInput('tables', [
      table(2, 0, 0),
      table(15, null, null),
      table(16, null, null),
      table(17, null, null),
      table(18, null, null),
      table(19, null, null),
    ]);
    fixture.detectChanges();

    expect(fixture.componentInstance.cells().map(({ x, y }) => [x, y]))
      .toEqual([[0, 0], [174, 0], [348, 0], [522, 0], [696, 0], [0, 140]]);
  });

  it('respects local drag overrides and irregular explicit positions without changing list order', () => {
    fixture.componentRef.setInput('tables', [
      table(15, null, null),
      table(2, 0, 0),
      table(3, 190, 0),
      table(16, null, null),
    ]);
    fixture.detectChanges();
    fixture.componentInstance.localPositions.set(new Map([[2, { x: 522, y: 0 }]]));

    expect(fixture.componentInstance.cells().map(({ table: item, x, y }) => [item.id, x, y]))
      .toEqual([[15, 0, 0], [2, 522, 0], [3, 190, 0], [16, 696, 0]]);
  });

  it('shows the session opener in the occupied tile and accessible label', () => {
    fixture.componentRef.setInput('tables', [{
      ...table(7, 0, 0),
      status: 'occupied',
      active_session: {
        id: 41, order_id: 90, opened_by: 4,
        waiter: { id: 4, first_name: 'Ana', last_name: 'Rojas' },
        opened_at: '2026-09-23T12:00:00Z', closed_at: null, guest_count: 2,
      },
    }]);
    fixture.detectChanges();

    const tile = fixture.nativeElement.querySelector('.table-cell') as HTMLElement;
    expect(tile.getAttribute('aria-label')).toContain('Mesero: Ana Rojas');
    expect(tile.querySelector('.waiter')?.textContent?.trim()).toBe('Ana');
    expect(tile.textContent).not.toContain('#41');
  });

  it('keeps an anonymous QR session unnamed rather than inventing a waiter', () => {
    fixture.componentRef.setInput('tables', [{
      ...table(8, 0, 0),
      status: 'occupied',
      active_session: {
        id: 42, order_id: 91, opened_by: null, waiter: null,
        opened_at: '2026-09-23T12:00:00Z', closed_at: null, guest_count: 2,
      },
    }]);
    fixture.detectChanges();

    const tile = fixture.nativeElement.querySelector('.table-cell') as HTMLElement;
    expect(tile.getAttribute('aria-label')).not.toContain('Mesero:');
    expect(tile.querySelector('.waiter')).toBeNull();
  });

  // QUI-1316 — la tarjeta muestra a quién pertenece la cuenta abierta.
  it('shows the alias of an open account on the table card', () => {
    fixture.componentRef.setInput('tables', [{
      ...table(9, 0, 0),
      status: 'occupied',
      active_session: {
        id: 43, order_id: 92, opened_by: 4, waiter: null,
        opened_at: '2026-12-19T12:00:00Z', closed_at: null, guest_count: null,
        customer_label: 'Señora de rojo',
      },
    }]);
    fixture.detectChanges();

    const tile = fixture.nativeElement.querySelector('.table-cell') as HTMLElement;
    expect(tile.querySelector('.customer')?.textContent?.trim()).toBe('Señora de rojo');
    expect(tile.getAttribute('aria-label')).toContain('Cuenta: Señora de rojo');
  });

  it('shows «Consumidor final» without a customer and nothing on a free table', () => {
    fixture.componentRef.setInput('tables', [
      {
        ...table(10, 0, 0),
        status: 'occupied',
        active_session: {
          id: 44, order_id: 93, opened_by: 4, waiter: null,
          opened_at: '2026-12-19T12:00:00Z', closed_at: null, guest_count: null,
          customer_label: null,
        },
      },
      table(11, 200, 0),
    ]);
    fixture.detectChanges();

    const lines = Array.from(
      fixture.nativeElement.querySelectorAll('.customer') as NodeListOf<HTMLElement>,
    ).map((line) => line.textContent?.trim());
    expect(lines).toEqual(['Consumidor final']);
  });
});

// Hotfix «Limpieza → Disponible»: un toque en la píldora libera la mesa.
describe('TableFloorMapComponent cleaning pill', () => {
  let fixture: ComponentFixture<TableFloorMapComponent>;
  let tablesService: jasmine.SpyObj<TablesService>;
  let toast: jasmine.SpyObj<ToastService>;
  const permissions = signal<string[]>(['store:tables:update']);

  const cleaningTable = (id: number, extra: Partial<Table> = {}): Table => ({
    ...table(id, (id - 1) * 200, 0),
    status: 'cleaning',
    ...extra,
  });

  const render = (tables: Table[]): void => {
    fixture.componentRef.setInput('tables', tables);
    fixture.detectChanges();
  };

  /** La etiqueta de estado y, si la mesa la tiene, su acción. */
  const labels = (): HTMLElement[] =>
    Array.from(fixture.nativeElement.querySelectorAll('.table-cell .status, .table-cell .action, .table-cell .headline') as NodeListOf<HTMLElement>);
  const pill = (): HTMLElement => labels()[labels().length - 1];

  /** Toque real: pointerdown + pointerup + click sobre la píldora. */
  const tap = (el: HTMLElement): void => {
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1 }));
    el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 1 }));
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 }));
  };

  beforeEach(async () => {
    permissions.set(['store:tables:update']);
    tablesService = jasmine.createSpyObj('TablesService', ['releaseTable']);
    toast = jasmine.createSpyObj('ToastService', ['success', 'error']);
    await TestBed.configureTestingModule({
      imports: [TableFloorMapComponent],
      providers: [
        provideZonelessChangeDetection(),
        ...DATA_PROVIDERS,
        { provide: AdminTablesSseService, useValue: { paidSessionIds: signal(new Set()) } },
        { provide: TablesService, useValue: tablesService },
        { provide: ToastService, useValue: toast },
        { provide: AuthFacade, useValue: { userPermissions: permissions } },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(TableFloorMapComponent);
  });

  afterEach(() => fixture.destroy());

  it('marks a cleaning table available in one tap without opening the card', () => {
    tablesService.releaseTable.and.returnValue(of({ ...cleaningTable(5), status: 'available' }));
    render([cleaningTable(5)]);
    const clicked = jasmine.createSpy('tableClicked');
    const released = jasmine.createSpy('tableReleased');
    fixture.componentInstance.tableClicked.subscribe(clicked);
    fixture.componentInstance.tableReleased.subscribe(released);

    const el = pill();
    expect(el.getAttribute('role')).toBe('button');
    expect(el.getAttribute('tabindex')).toBe('0');
    expect(el.getAttribute('title')).toBe('Marcar disponible');
    expect(el.classList).toContain('is-action');

    tap(el);

    expect(tablesService.releaseTable).toHaveBeenCalledOnceWith(5, null);
    expect(toast.success).toHaveBeenCalledOnceWith('Mesa 5 disponible');
    expect(released).toHaveBeenCalledOnceWith(jasmine.objectContaining({ id: 5 }));
    expect(clicked).not.toHaveBeenCalled();
  });

  it('closes the active session through releaseTable when the cleaning table still has one', () => {
    tablesService.releaseTable.and.returnValue(of(cleaningTable(6)));
    render([cleaningTable(6, {
      active_session: {
        id: 77, order_id: 9, opened_by: 1, waiter: null,
        opened_at: '2026-12-20T12:00:00Z', closed_at: null, guest_count: 2,
      },
    })]);

    tap(pill());

    expect(tablesService.releaseTable).toHaveBeenCalledOnceWith(6, 77);
  });

  it('supports Enter on the focused pill', () => {
    tablesService.releaseTable.and.returnValue(of(cleaningTable(5)));
    render([cleaningTable(5)]);

    pill().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));

    expect(tablesService.releaseTable).toHaveBeenCalledOnceWith(5, null);
  });

  it('ignores repeated taps while saving', () => {
    const pending = new Subject<Table>();
    tablesService.releaseTable.and.returnValue(pending);
    render([cleaningTable(5)]);

    tap(pill());
    fixture.detectChanges();
    expect(pill().getAttribute('aria-disabled')).toBe('true');
    expect(pill().classList).toContain('is-busy');
    tap(pill());

    expect(tablesService.releaseTable).toHaveBeenCalledTimes(1);
    pending.next(cleaningTable(5));
    pending.complete();
    fixture.detectChanges();
    expect(pill().getAttribute('aria-disabled')).toBe('false');
  });

  it('warns and keeps the table in cleaning when saving fails', () => {
    tablesService.releaseTable.and.returnValue(throwError(() => 'Sin permiso'));
    render([cleaningTable(5)]);
    const released = jasmine.createSpy('tableReleased');
    fixture.componentInstance.tableReleased.subscribe(released);

    tap(pill());

    expect(toast.error).toHaveBeenCalledOnceWith('Sin permiso');
    expect(released).not.toHaveBeenCalled();
    expect(fixture.componentInstance.releasingTableId()).toBeNull();
  });

  it('keeps today\'s behavior without permission: the pill is not a button and opens the card', () => {
    permissions.set([]);
    render([cleaningTable(5)]);
    const clicked = jasmine.createSpy('tableClicked');
    fixture.componentInstance.tableClicked.subscribe(clicked);

    const el = pill();
    expect(el.getAttribute('role')).toBeNull();
    tap(el);

    expect(tablesService.releaseTable).not.toHaveBeenCalled();
    expect(clicked).toHaveBeenCalledOnceWith(jasmine.objectContaining({ id: 5 }));
  });

  it('leaves the pill of tables in other states untouched', () => {
    render([{ ...table(3, 0, 0), status: 'reserved' }]);
    const clicked = jasmine.createSpy('tableClicked');
    fixture.componentInstance.tableClicked.subscribe(clicked);

    const el = pill();
    expect(el.getAttribute('role')).toBeNull();
    expect(el.classList).not.toContain('is-action');
    tap(el);

    expect(tablesService.releaseTable).not.toHaveBeenCalled();
    expect(clicked).toHaveBeenCalledOnceWith(jasmine.objectContaining({ id: 3 }));
  });
});

// QUI-1362 — al anular el cobro la mesa deja de verse «Pagada» sin recargar.
describe('TableFloorMapComponent mesa pagada', () => {
  const paidSessionIds = signal<ReadonlySet<number>>(new Set());
  let fixture: ComponentFixture<TableFloorMapComponent>;

  const occupied = (paid_at: string | null, payment_state?: 'unpaid' | 'paid'): Table => ({
    ...table(9, 0, 0),
    status: 'occupied',
    active_session: {
      id: 41, order_id: 90, opened_by: 4, waiter: null,
      opened_at: '2026-12-22T12:00:00Z', closed_at: null, guest_count: 2, paid_at,
      ...(payment_state
        ? {
            account: {
              item_count: 1, to_fire_count: 0, in_kitchen_count: 0, to_deliver_count: 0,
              money: { grand_total: 100, balance_due: payment_state === 'paid' ? 0 : 100, payment_state },
            },
          }
        : {}),
    },
  });
  const isPaid = (row: Table): boolean => {
    fixture.componentRef.setInput('tables', [row]);
    fixture.detectChanges();
    return fixture.componentInstance.cells()[0].isPaid;
  };

  beforeEach(async () => {
    paidSessionIds.set(new Set());
    await TestBed.configureTestingModule({
      imports: [TableFloorMapComponent],
      providers: [
        provideZonelessChangeDetection(),
        ...DATA_PROVIDERS,
        { provide: AdminTablesSseService, useValue: { paidSessionIds } },
        { provide: TablesService, useValue: jasmine.createSpyObj('TablesService', ['releaseTable']) },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
        { provide: AuthFacade, useValue: { userPermissions: signal<string[]>([]) } },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(TableFloorMapComponent);
  });

  afterEach(() => fixture.destroy());

  it('sigue el aviso en vivo: pagada al cobrar y por cobrar al anular', () => {
    expect(isPaid(occupied(null))).toBeFalse();
    paidSessionIds.set(new Set([41]));
    expect(isPaid(occupied(null))).toBeTrue();
    paidSessionIds.set(new Set());
    expect(isPaid(occupied(null))).toBeFalse();
  });

  it('una marca vieja de un cobro anulado antes de esta versión no la muestra pagada', () => {
    expect(isPaid(occupied('2026-12-22T14:00:00Z', 'unpaid'))).toBeFalse();
    expect(isPaid(occupied('2026-12-22T14:00:00Z', 'paid'))).toBeTrue();
    // Una cuenta de $0 nunca tiene pagos: manda la marca.
    const free = occupied('2026-12-22T14:00:00Z', 'unpaid');
    free.active_session!.account!.money!.grand_total = 0;
    expect(isPaid(free)).toBeTrue();
    // Cocina no recibe montos: manda la marca.
    expect(isPaid(occupied('2026-12-22T14:00:00Z'))).toBeTrue();
  });
});

// QUI-1387 — espacio propio al arrastrar y «Alinear mesas».
describe('TableFloorMapComponent edición del plano', () => {
  let fixture: ComponentFixture<TableFloorMapComponent>;
  let toast: jasmine.SpyObj<ToastService>;
  let saved: TablesRepositionedEvent[];
  const permissions = signal<string[]>(['store:tables:update']);

  beforeEach(async () => {
    permissions.set(['store:tables:update']);
    saved = [];
    toast = jasmine.createSpyObj('ToastService', ['success', 'error', 'info', 'warning']);
    await TestBed.configureTestingModule({
      imports: [TableFloorMapComponent],
      providers: [
        provideZonelessChangeDetection(),
        ...DATA_PROVIDERS,
        { provide: AdminTablesSseService, useValue: { paidSessionIds: signal(new Set()) } },
        { provide: TablesService, useValue: jasmine.createSpyObj('TablesService', ['releaseTable']) },
        { provide: ToastService, useValue: toast },
        { provide: AuthFacade, useValue: { userPermissions: permissions } },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(TableFloorMapComponent);
    fixture.componentInstance.tablesRepositioned.subscribe((ev) => saved.push(ev));
  });

  afterEach(() => fixture.destroy());

  const render = (tables: Table[], editable = true) => {
    fixture.componentRef.setInput('tables', tables);
    fixture.componentRef.setInput('editable', editable);
    fixture.detectChanges();
    fixture.componentInstance.zoom.set(1);
    fixture.detectChanges();
  };
  const el = () => fixture.nativeElement as HTMLElement;
  const tile = (index: number) => el().querySelectorAll<HTMLElement>('.table-cell')[index];
  const places = () => fixture.componentInstance.cells().map(({ x, y }) => [x, y]);
  const pointer = (type: string, x: number, y: number, pointerId = 1) =>
    new PointerEvent(type, { bubbles: true, button: 0, pointerId, pointerType: 'touch', clientX: x, clientY: y });
  /** Arrastra una mesa; la distancia va en las medidas en que se guarda. */
  const drag = (index: number, dx: number, dy: number, release = true) => {
    const target = tile(index);
    const [x, y] = [dx * FLOOR_DRAW_SCALE, dy * FLOOR_DRAW_SCALE];
    target.dispatchEvent(pointer('pointerdown', 0, 0));
    target.dispatchEvent(pointer('pointermove', x, y));
    fixture.detectChanges();
    if (release) target.dispatchEvent(pointer('pointerup', x, y));
    fixture.detectChanges();
  };
  const button = (text: string) =>
    [...el().querySelectorAll<HTMLButtonElement>('.align-bar button')].find((b) =>
      b.textContent?.includes(text),
    );
  const click = (text: string) => {
    button(text)!.click();
    fixture.detectChanges();
  };

  it('abre un plano con mesas pegadas sin moverlas ni guardar', () => {
    render([table(1, 0, 0), table(2, 30, 20)]);
    expect(places()).toEqual([[0, 0], [30, 20]]);
    expect(saved).toEqual([]);
  });

  it('al soltar una mesa sobre otra la deja en el hueco más cercano', () => {
    render([table(1, 0, 0), table(2, 600, 0)]);
    drag(1, -560, 20, false);
    const spot = el().querySelector<HTMLElement>('.drop-spot')!;
    expect(parseFloat(spot.style.left)).toBeCloseTo(40 * FLOOR_DRAW_SCALE, 1);
    expect(parseFloat(spot.style.top)).toBeCloseTo(140 * FLOOR_DRAW_SCALE, 1);
    expect(spot.offsetHeight).toBe(FLOOR_CARD.height);

    tile(1).dispatchEvent(pointer('pointerup', -560, 20));
    fixture.detectChanges();
    expect(saved).toEqual([
      { source: 'drag', positions: [{ id: 2, pos_x: 40, pos_y: 140 }] },
    ]);
    expect(places()).toEqual([[0, 0], [40, 140]]);
    expect(el().querySelector('.drop-spot')).toBeNull();
  });

  it('muestra la guía y empareja la mesa con su vecina', () => {
    render([table(1, 0, 0), table(2, 600, 300)]);
    drag(1, 0, -296, false);
    const line = el().querySelector('.guide--horizontal')!.getBoundingClientRect();
    const neighbor = tile(0).getBoundingClientRect();
    expect(line.top + line.height / 2).toBeCloseTo(neighbor.top + neighbor.height / 2, 0);
    tile(1).dispatchEvent(pointer('pointerup', 0, -296));
    expect(saved[0].positions).toEqual([{ id: 2, pos_x: 600, pos_y: 0 }]);
  });

  it('guarda también el lugar de las mesas que el plano ubicó solo', () => {
    render([table(1, null, null), table(2, null, null), table(3, null, null)]);
    drag(0, 0, 500);
    expect(places()).toEqual([[0, 500], [174, 0], [348, 0]]);
    expect(saved[0].positions.map((p) => p.id)).toEqual([1, 2, 3]);
  });

  it('un segundo dedo cancela el arrastre y la mesa vuelve a su lugar', () => {
    // El navegador no conoce un segundo dedo simulado.
    spyOn(Element.prototype, 'setPointerCapture');
    render([table(1, 0, 0), table(2, 600, 0)]);
    drag(1, 200, 200, false);
    el().querySelector('.floor-viewport')!.dispatchEvent(pointer('pointerdown', 5, 5, 2));
    fixture.detectChanges();
    expect(places()).toEqual([[0, 0], [600, 0]]);
    expect(saved).toEqual([]);
  });

  it('un toque sin arrastre sigue abriendo la mesa', () => {
    render([table(1, 0, 0), table(2, 600, 0)]);
    const clicked = jasmine.createSpy('tableClicked');
    fixture.componentInstance.tableClicked.subscribe(clicked);
    drag(0, 1.5, 1.5);
    expect(clicked).toHaveBeenCalledTimes(1);
    expect(places()).toEqual([[0, 0], [600, 0]]);
    expect(saved).toEqual([]);
  });

  it('muestra el resultado antes de guardar, guarda todo junto y permite deshacer', () => {
    render([table(1, 0, 0), table(2, 180, 20), table(3, 90, 60)]);
    const before = places();
    click('Alinear mesas');
    const aligned = places();
    expect(aligned).not.toEqual(before);
    expect(saved).toEqual([]);

    click('Guardar');
    expect(saved.length).toBe(1);
    expect(saved[0].source).toBe('align');
    expect(places()).toEqual(aligned);

    click('Deshacer');
    expect(saved[1].source).toBe('undo');
    expect(places()).toEqual(before);
    expect(button('Deshacer')).toBeUndefined();
  });

  it('cancelar deja el plano como estaba', () => {
    render([table(1, 0, 0), table(2, 180, 20)]);
    click('Alinear mesas');
    click('Cancelar');
    expect(places()).toEqual([[0, 0], [180, 20]]);
    expect(saved).toEqual([]);
  });

  it('cancelar conserva el acercamiento que tenía la persona', () => {
    render([table(1, 0, 0), table(2, 180, 20)]);
    const map = fixture.componentInstance;
    map.zoom.set(1.8);
    map.panX.set(-120);
    map.panY.set(35);
    click('Alinear mesas');
    click('Cancelar');
    expect([map.zoom(), map.panX(), map.panY()]).toEqual([1.8, -120, 35]);
  });

  it('si no se pudo guardar «Deshacer», se puede intentar otra vez', () => {
    render([table(1, 0, 0), table(2, 180, 20)]);
    click('Alinear mesas');
    click('Guardar');
    const aligned = places();
    const alignedTables = aligned.map(([x, y], i) => table(i + 1, x, y));
    render(alignedTables);
    click('Deshacer');
    expect(places()).toEqual([[0, 0], [180, 20]]);
    expect(button('Deshacer')).toBeUndefined();

    // El guardado falla: la página devuelve las mesas a lo último guardado.
    render(alignedTables.map((t) => ({ ...t })));
    click('Deshacer');
    expect(places()).toEqual([[0, 0], [180, 20]]);
    expect(saved.map((s) => s.source)).toEqual(['align', 'undo', 'undo']);
  });

  it('avisa y no mueve nada si una zona no cabe sin cambiar de lado', () => {
    const plan = [
      [0, 0], [160, 6], [320, 0], [0, 140], [160, 146], [320, 140],
      [494, 0], [668, 0], [494, 140], [668, 140],
    ];
    render(plan.map(([x, y], i) => ({ ...table(i + 1, x, y), zone: i < 6 ? 'A' : 'B' })));
    fixture.componentInstance.setScope('zone:A');
    fixture.detectChanges();
    click('Alinear mesas');
    expect(toast.warning).toHaveBeenCalledOnceWith(
      jasmine.stringMatching('No hay espacio para alinear estas mesas sin mover las demás'),
    );
    expect(places()).toEqual(plan);
    expect(fixture.componentInstance.isPreviewing()).toBeFalse();
  });

  it('con una sola mesa elegida pide al menos dos', () => {
    render([table(1, 0, 0), table(2, 180, 20)]);
    fixture.componentInstance.setScope('picked');
    fixture.detectChanges();
    drag(1, 0, 0);
    click('Alinear mesas');
    expect(toast.info).toHaveBeenCalledOnceWith('Se necesitan al menos dos mesas para alinear');
  });

  it('en la vista previa no se arrastran las mesas', () => {
    render([table(1, 0, 0), table(2, 180, 20)]);
    click('Alinear mesas');
    const aligned = places();
    fixture.componentInstance.zoom.set(1);
    drag(0, 300, 300);
    expect(places()).toEqual(aligned);
    expect(saved).toEqual([]);
  });

  it('avisa cuando ya están alineadas', () => {
    render([table(1, 0, 0), table(2, 174, 0)]);
    click('Alinear mesas');
    expect(toast.info).toHaveBeenCalledOnceWith('Las mesas ya están alineadas');
    expect(fixture.componentInstance.isPreviewing()).toBeFalse();
  });

  it('alinea solo una zona', () => {
    render([
      { ...table(1, 0, 0), zone: 'Terraza' },
      { ...table(2, 180, 20), zone: 'Terraza' },
      { ...table(3, 0, 600), zone: 'Salón' },
      { ...table(4, 180, 620), zone: 'Salón' },
    ]);
    expect(fixture.componentInstance.scopeOptions().map((o) => o.label)).toEqual([
      'Todo el plano', 'Salón', 'Terraza', 'Elegir mesas',
    ]);
    fixture.componentInstance.setScope('zone:Salón');
    fixture.detectChanges();
    click('Alinear mesas');
    expect(places().slice(0, 2)).toEqual([[0, 0], [180, 20]]);
    expect(places()[2][1]).toBe(places()[3][1]);
  });

  it('alinea solo las mesas tocadas', () => {
    render([table(1, 0, 0), table(2, 180, 20), table(3, 700, 33)]);
    const clicked = jasmine.createSpy('tableClicked');
    fixture.componentInstance.tableClicked.subscribe(clicked);
    fixture.componentInstance.setScope('picked');
    fixture.detectChanges();
    expect(button('Alinear mesas')!.disabled).toBeTrue();

    drag(0, 0, 0);
    drag(1, 0, 0);
    expect(clicked).not.toHaveBeenCalled();
    expect(el().querySelectorAll('.is-scoped').length).toBe(2);
    click('Alinear mesas');
    expect(places()[0][1]).toBe(places()[1][1]);
    expect(places()[2]).toEqual([700, 33]);
  });

  it('al elegir mesas o en la vista previa, tocar «Limpieza» no libera la mesa', () => {
    const service = TestBed.inject(TablesService) as jasmine.SpyObj<TablesService>;
    service.releaseTable.and.returnValue(of(table(1, 0, 0)));
    const release = () => tile(0).querySelector<HTMLElement>('.is-action');
    const pill = () => release() ?? tile(0).querySelector<HTMLElement>('.status')!;
    const tapPill = () => {
      pill().dispatchEvent(pointer('pointerdown', 0, 0));
      pill().dispatchEvent(pointer('pointerup', 0, 0));
      pill().click();
      fixture.detectChanges();
    };
    render([{ ...table(1, 0, 0), status: 'cleaning' }, table(2, 180, 20)]);

    fixture.componentInstance.setScope('picked');
    fixture.detectChanges();
    expect(release()).toBeNull();
    tapPill();
    expect(tile(0).classList).toContain('is-scoped');

    fixture.componentInstance.setScope('all');
    fixture.detectChanges();
    click('Alinear mesas');
    tapPill();
    expect(fixture.componentInstance.isPreviewing()).toBeTrue();
    expect(service.releaseTable).not.toHaveBeenCalled();

    click('Cancelar');
    tapPill();
    expect(service.releaseTable).toHaveBeenCalledTimes(1);
  });

  it('no ofrece alinear en solo lectura ni sin permiso de editar mesas', () => {
    render([table(1, 0, 0), table(2, 180, 20)], false);
    expect(el().querySelector('.align-bar')).toBeNull();
    drag(0, 300, 300);
    expect(places()).toEqual([[0, 0], [180, 20]]);

    permissions.set([]);
    render([table(1, 0, 0), table(2, 180, 20)], true);
    expect(el().querySelector('.align-bar')).toBeNull();
  });
});

// QUI-1388 — la mesa muestra cómo va su cuenta y el mapa responde mejor.
describe('TableFloorMapComponent información y movimiento', () => {
  let fixture: ComponentFixture<TableFloorMapComponent>;
  const NOW = new Date('2026-12-24T23:00:00.000Z');

  type Session = NonNullable<Table['active_session']>;
  type Account = NonNullable<Session['account']>;
  type Money = NonNullable<Account['money']>;

  const account = (patch: Partial<Account> = {}, money: Partial<Money> | null = {}): Account => ({
    item_count: 4, to_fire_count: 0, in_kitchen_count: 0, to_deliver_count: 0,
    money: money && { grand_total: 48000, balance_due: 48000, payment_state: 'unpaid', ...money },
    ...patch,
  });
  const occupied = (id: number, acc: Account, patch: Partial<Table> = {}, session: Partial<Session> = {}): Table => ({
    ...table(id, (id - 1) * 160, 0),
    status: 'occupied',
    active_session: {
      id: id * 10, order_id: id * 100, opened_by: 4,
      waiter: { id: 4, first_name: 'Luis', last_name: 'Rojas' },
      opened_at: '2026-12-24T21:40:00.000Z', closed_at: null, guest_count: 3,
      customer_label: 'Marta R.', account: acc, ...session,
    },
    ...patch,
  });

  const tiles = () =>
    Array.from(fixture.nativeElement.querySelectorAll('.table-cell') as NodeListOf<HTMLElement>);
  const text = (el: Element | null | undefined) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
  const map = () => fixture.componentInstance;
  const viewport = () => fixture.nativeElement.querySelector('.floor-viewport') as HTMLElement;
  const render = (tables: Table[], zoom = 1) => {
    fixture.componentRef.setInput('tables', tables);
    fixture.detectChanges();
    map().zoom.set(zoom);
    fixture.detectChanges();
  };
  const fire = (el: HTMLElement, type: string, x: number, y: number, t: number) => {
    const ev = new PointerEvent(type, { bubbles: true, button: 0, pointerId: 1, clientX: x, clientY: y });
    Object.defineProperty(ev, 'timeStamp', { value: t });
    el.dispatchEvent(ev);
  };
  /** Arrastre rápido hacia la derecha, soltado en movimiento. */
  const fling = (el: HTMLElement) => {
    fire(el, 'pointerdown', 100, 100, 0);
    fire(el, 'pointermove', 120, 100, 16);
    fire(el, 'pointermove', 140, 100, 32);
    fire(el, 'pointermove', 160, 100, 48);
    fire(el, 'pointerup', 160, 100, 50);
  };
  const reduceMotion = (reduce: boolean) =>
    spyOn(window, 'matchMedia').and.callFake(
      (query: string) => ({ matches: reduce && query.includes('reduced-motion') }) as MediaQueryList,
    );

  beforeEach(async () => {
    jasmine.clock().install();
    jasmine.clock().mockDate(NOW);
    await TestBed.configureTestingModule({
      imports: [TableFloorMapComponent],
      providers: [
        provideZonelessChangeDetection(),
        ...DATA_PROVIDERS,
        { provide: NotificationsFacade, useValue: { notifications: signal([]), unreadCount: signal(0) } },
        { provide: AdminTablesSseService, useValue: { paidSessionIds: signal(new Set()) } },
        { provide: TablesService, useValue: jasmine.createSpyObj('TablesService', ['releaseTable']) },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
        { provide: AuthFacade, useValue: { userPermissions: signal<string[]>(['store:tables:update']) } },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(TableFloorMapComponent);
  });

  afterEach(() => {
    fixture.destroy();
    jasmine.clock().uninstall();
  });

  const notes = (tile: Element) => Array.from(tile.querySelectorAll('.note')).map(text);
  /** El estado y, si hay, lo que falta atender o el día de la reserva. */
  const statusOf = (tile: Element) =>
    ['.status', '.status-rest'].map((part) => text(tile.querySelector(part))).filter(Boolean);

  it('muestra nombre, tiempo, estado, lo que debe, cliente, mesero y personas', () => {
    render([occupied(1, account({ to_fire_count: 2 }))]);
    const [tile] = tiles();
    expect(text(tile.querySelector('.table-number'))).toBe('1');
    expect(tile.querySelector('.table-name')).toBeNull();
    expect(tile.getAttribute('aria-label')).toContain('Mesa 1 - Pidiendo · 2 sin enviar - Por pagar $48.000 Consumo $48.000 $16.000 c/u');
    expect(text(tile.querySelector('.time'))).toBe('1 h 20');
    expect(statusOf(tile)).toEqual(['Pidiendo', '2 sin enviar']);
    expect(text(tile.querySelector('.headline'))).toBe('$48.000');
    expect(notes(tile)).toEqual(['Consumo $48.000', '$16.000 c/u']);
    expect(text(tile.querySelector('.customer'))).toBe('Marta R.');
    expect(text(tile.querySelector('.waiter'))).toBe('Luis');
    expect(text(tile.querySelector('.people'))).toBe('3/4');
    expect(tile.getAttribute('aria-label')).toContain('3/4 personas');
    expect(tile.textContent).not.toContain('Sin zona');
    expect(tile.textContent).not.toContain('Ocupada');
    jasmine.clock().tick(60_000);
    fixture.detectChanges();
    expect(text(tile.querySelector('.time'))).toBe('1 h 21');
  });

  it('cada estado dice cómo va la cuenta, con su color y sus montos', () => {
    const partial = { payment_state: 'partial', grand_total: 90000, balance_due: 60000 } as const;
    const whole = ['Consumo $48.000', '$16.000 c/u'];
    const cases: Array<[Account, string, string[], string, string[], string]> = [
      [account({ in_kitchen_count: 1 }), 'occupied', ['En cocina'], '$48.000', whole, 'En cocina - Por pagar $48.000'],
      [account({ in_kitchen_count: 1, to_deliver_count: 1 }), 'occupied', ['En cocina', '1 listo'], '$48.000', whole, 'En cocina · 1 listo'],
      [account({ to_deliver_count: 3 }), 'deliver', ['3 por entregar'], '$48.000', whole, '3 listos por entregar'],
      [account({ to_deliver_count: 1 }), 'deliver', ['1 por entregar'], '$48.000', whole, '1 listo por entregar'],
      [account(), 'charge', ['Para cobrar'], '$48.000', whole, 'Para cobrar'],
      [account({}, partial), 'charge', ['Pago parcial'], '$60.000', ['Consumo $90.000', '$30.000 c/u'], 'Por pagar $60.000 Consumo $90.000'],
      [account({}, { payment_state: 'paid', balance_due: 0 }), 'paid', ['Pagada'], '$0', whole, 'Pagada - Por pagar $0 Consumo $48.000'],
      // A crédito queda en grande el total, aunque el servidor diga que no hay saldo.
      [account({}, { payment_state: 'credit', balance_due: 0 }), 'credit', ['A crédito'], '$48.000', whole, 'A crédito $48.000'],
    ];
    render(cases.map(([acc], i) => occupied(i + 1, acc)));
    const colors = tiles().map((tile, i) => {
      const [, tone, status, headline, lines, spoken] = cases[i];
      const name = status.join(' ');
      expect(tile.dataset['tone']).withContext(name).toBe(tone);
      expect(statusOf(tile)).toEqual(status);
      expect(text(tile.querySelector('.headline'))).withContext(name).toBe(headline);
      expect(notes(tile)).withContext(name).toEqual(lines);
      expect(tile.getAttribute('aria-label')).toContain(spoken);
      return `${tone}: ${getComputedStyle(tile).backgroundImage}`;
    });
    // Rojo, morado, azul, turquesa y gris azulado.
    expect(new Set(colors).size).toBe(5);
    expect(new Set(colors.map((color) => color.split(': ')[1])).size).toBe(5);
  });

  it('sin permiso para ver montos no aparece ningún valor y el espacio lo usan los productos', () => {
    render([occupied(1, account({ in_kitchen_count: 1 }, null))]);
    const [tile] = tiles();
    for (const word of ['$', 'Por pagar', 'Consumo $', 'c/u']) expect(tile.outerHTML).not.toContain(word);
    expect(text(tile.querySelector('.headline'))).toBe('4 productos');
    expect(tile.querySelector('.notes')).toBeNull();
  });

  it('el valor por persona se redondea a la centena y sin personas registradas no sale', () => {
    const total = account({}, { grand_total: 154900, balance_due: 154900 });
    render([
      occupied(1, total, {}, { guest_count: 4 }),
      occupied(2, total, {}, { guest_count: null }),
      occupied(3, account({}, { grand_total: 9001, balance_due: 9001 }), {}, { guest_count: 2 }),
    ]);
    expect(tiles().map(notes)).toEqual([
      ['Consumo $154.900', '$38.700 c/u'], ['Consumo $154.900'], ['Consumo $9.001', '$4.500,5 c/u'],
    ]);
    expect(tiles().map((tile) => text(tile.querySelector('.people')))).toEqual(['4/4', '4 puestos', '2/4']);
  });

  it('libre: zona y puestos; reservada: hora y nombre; limpieza: «Dejar libre»', () => {
    const booking = {
      id: 1, booking_number: 'R1', date: '2026-12-24T00:00:00.000Z', start_time: '20:30', end_time: '22:00',
      status: 'confirmed', product: null,
      customer: { id: 1, first_name: 'Familia', last_name: 'Rojas' },
    };
    const tomorrow = { ...booking, date: '2026-12-25T00:00:00.000Z' };
    render([
      { ...table(1, 0, 0), zone: 'Salón' },
      { ...table(2, 160, 0), status: 'reserved', pending_bookings: [booking, { ...booking, id: 2 }] },
      { ...table(3, 320, 0), status: 'reserved', pending_bookings: [tomorrow] },
      { ...table(4, 480, 0), status: 'cleaning', zone: 'Terraza' },
    ]);
    const seen = tiles().map((tile) => [
      ...statusOf(tile),
      text(tile.querySelector('.headline')),
      ...notes(tile),
      text(tile.querySelector('.action')),
    ]);
    expect(seen).toEqual([
      ['Disponible', 'Libre', 'Salón', '4 puestos', 'Abrir'],
      ['Reservada', '8:30 p. m.', 'Familia Rojas', '4 puestos', '+1 reserva', 'Sentar'],
      ['Reservada', 'Mañana', '8:30 p. m.', 'Familia Rojas', '4 puestos', 'Sentar'],
      ['Limpieza', 'Por limpiar', 'Terraza', '4 puestos', 'Dejar libre'],
    ]);
    expect(tiles()[2].getAttribute('aria-label')).toContain('Reservada · Mañana');
    expect(tiles().map((tile) => text(tile.querySelector('.strip-note')))).toEqual(['libre', '', '', '']);
    expect(tiles().map((tile) => tile.dataset['tone'])).toEqual(['available', 'reserved', 'reserved', 'cleaning']);
  });

  it('«Abrir» usa el toque de la mesa; al editar el plano no se ofrece', () => {
    render([table(1, 0, 0)]);
    const clicked = jasmine.createSpy('tableClicked');
    map().tableClicked.subscribe(clicked);
    const action = tiles()[0].querySelector<HTMLElement>('.action')!;
    fire(action, 'pointerdown', 50, 50, 0);
    fire(action, 'pointerup', 50, 50, 20);
    expect(clicked).toHaveBeenCalledOnceWith(jasmine.objectContaining({ id: 1 }));
    fixture.componentRef.setInput('editable', true);
    fixture.detectChanges();
    expect(tiles()[0].querySelector('.action')).toBeNull();
  });

  it('al editar el plano dice quién ocupa la mesa, sin saldo, avance ni tiempo que puedan ser viejos', () => {
    fixture.componentRef.setInput('editable', true);
    render([occupied(1, account({ to_fire_count: 2 }), { zone: 'Salón' })]);
    const [tile] = tiles();
    expect(text(tile.querySelector('.status'))).toBe('Ocupada');
    expect(text(tile.querySelector('.headline'))).toBe('Con cuenta');
    expect(notes(tile)).toEqual(['Salón']);
    expect(text(tile.querySelector('.customer'))).toBe('Marta R.');
    expect(tile.querySelector('.time')).toBeNull();
    // El nombre completo también se lee aquí, donde la mesa no es un botón.
    expect(tile.getAttribute('role')).toBe('group');
    expect(tile.getAttribute('aria-label')).toContain('Mesa 1');
    for (const word of ['$', 'Consumo $', 'sin enviar']) expect(tile.outerHTML).not.toContain(word);
  });

  it('Enter y Espacio abren la mesa enfocada; al editar o en «Dejar libre» no', () => {
    render([table(1, 0, 0), { ...table(2, 160, 0), status: 'cleaning' }]);
    (TestBed.inject(TablesService).releaseTable as jasmine.Spy).and.returnValue(new Subject());
    const clicked = jasmine.createSpy('tableClicked');
    map().tableClicked.subscribe(clicked);
    const press = (el: Element, key: string, repeat = false) =>
      el.dispatchEvent(new KeyboardEvent('keydown', { key, repeat, bubbles: true, cancelable: true }));
    press(tiles()[0], 'Enter');
    press(tiles()[0], ' ');
    press(tiles()[0], 'Enter', true);
    expect(clicked).toHaveBeenCalledTimes(2);
    expect(clicked).toHaveBeenCalledWith(jasmine.objectContaining({ id: 1 }));
    press(tiles()[1].querySelector('.is-action')!, 'Enter');
    fixture.componentRef.setInput('editable', true);
    fixture.detectChanges();
    press(tiles()[0], 'Enter');
    expect(clicked).toHaveBeenCalledTimes(2);
  });

  it('nombres largos y millones caben en la mesa en los tres niveles', () => {
    const long = { name: 'Terraza cubierta del segundo piso junto a la ventana 128' };
    const tables: Table[] = [
      occupied(1, account({ item_count: 148, to_fire_count: 12 }, { payment_state: 'partial', grand_total: 223456789, balance_due: 123456789 }), long, {
        customer_label: 'Inversiones y Eventos del Caribe S.A.S.', guest_count: 120,
        waiter: { id: 4, first_name: 'Maximiliano', last_name: 'De la Espriella' },
      }),
      occupied(2, account({ to_deliver_count: 12 }, { grand_total: 12345678, balance_due: 12345678 }), { name: 'Mesa 12' }),
      occupied(3, account({ to_fire_count: 12 })),
      { ...table(4, 480, 0), ...long, zone: 'Zona de eventos del segundo piso' },
      { ...table(5, 640, 0), ...long, status: 'cleaning' },
    ];
    for (const zoom of [1, 0.6, 0.4]) {
      render(tables, zoom);
      tiles().forEach((tile, i) => {
        const box = tile.getBoundingClientRect();
        expect(box.width).withContext(`ancho ${i} @${zoom}`).toBeCloseTo(FLOOR_CARD.width * zoom, 0);
        expect(box.height).withContext(`alto ${i} @${zoom}`).toBeCloseTo(FLOOR_CARD.height * zoom, 0);
        const parts = tile.querySelectorAll('.table-number, .table-name, .time, .live, .status, .status-rest, .headline, .note, .customer, .waiter, .people, .action');
        parts.forEach((part) => {
          const r = part.getBoundingClientRect();
          if (r.width === 0) return;
          const name = `${part.className} ${i} @${zoom}`;
          expect(r.left).withContext(name).toBeGreaterThanOrEqual(box.left);
          expect(r.right).withContext(name).toBeLessThanOrEqual(box.right);
          expect(r.top).withContext(name).toBeGreaterThanOrEqual(box.top);
          expect(r.bottom).withContext(name).toBeLessThanOrEqual(box.bottom);
        });
        // El valor se lee completo, sin cortarse.
        const headline = tile.querySelector<HTMLElement>('.headline');
        if (headline && headline.clientWidth > 0) {
          const range = document.createRange();
          range.selectNodeContents(headline);
          expect(range.getBoundingClientRect().right).withContext(`valor ${i} @${zoom}`).toBeLessThanOrEqual(box.right - 8 * zoom);
        }
        // El número tampoco: cabe en la franja y no llega a los datos.
        const number = document.createRange();
        number.selectNodeContents(tile.querySelector('.table-number')!);
        const digits = number.getBoundingClientRect();
        const info = tile.querySelector('.cell-info')!;
        expect(digits.left).withContext(`número ${i} @${zoom}`).toBeGreaterThanOrEqual(box.left + 3 * zoom);
        expect(digits.right).withContext(`número ${i} @${zoom}`).toBeLessThanOrEqual(info.getBoundingClientRect().left);
        // El espacio del botón de acciones queda libre.
        const account = tile.querySelector('.account')?.getBoundingClientRect();
        if (account?.width) expect(account.right).withContext(`botón ${i} @${zoom}`).toBeLessThanOrEqual(box.right - 58 * zoom);
        // Las filas no se pisan entre sí.
        expect(info.scrollHeight).withContext(`alto de los datos ${i} @${zoom}`).toBeLessThanOrEqual(info.clientHeight);
        const rows = Array.from(info.children)
          .map((row) => row.getBoundingClientRect())
          .filter((r) => r.height > 0)
          .sort((a, b) => a.top - b.top);
        rows.slice(1).forEach((row, n) =>
          expect(row.top).withContext(`fila ${n + 1} de ${i} @${zoom}`).toBeGreaterThanOrEqual(rows[n].bottom - 0.5),
        );
      });
    }
  });

  it('el «⋯» se ve más grande, dentro de la mesa y sin tapar al cliente ni «Dejar libre»', () => {
    const list: Table[] = [
      occupied(1, account(), {}, { customer_label: 'Inversiones y Eventos del Caribe S.A.S.' }),
      { ...table(2, 160, 0), status: 'cleaning' },
    ];
    fixture.componentRef.setInput('actionTableIds', new Set([1, 2]));
    for (const [zoom, level, width, height] of [[1, 'full', 50, 43], [0.6, 'mid', 55, 48], [0.4, 'far', 57, 43]] as const) {
      render(list, zoom);
      expect(fixture.nativeElement.querySelector('.floor-layer').getAttribute('data-detail')).toBe(level);
      for (const tile of tiles()) {
        const button = tile.querySelector<HTMLElement>('.cell-actions')!;
        expect([button.offsetWidth, button.offsetHeight]).withContext(level).toEqual([width, height]);
        const [box, own] = [button, tile].map((el) => el.getBoundingClientRect());
        expect(box.right).withContext(level).toBeLessThan(own.right);
        expect(box.bottom).withContext(level).toBeLessThan(own.bottom);
        const data = tile.querySelector('.account, .action')!.getBoundingClientRect();
        if (data.width === 0) continue;
        expect(data.right <= box.left || data.bottom <= box.top).withContext(`${level} ${tile.dataset['tone']}`).toBeTrue();
      }
    }
  });

  it('sin «⋯», la mesa libre deja ese espacio a los datos y mide lo mismo (T144)', () => {
    fixture.componentRef.setInput('actionTableIds', new Set([2]));
    for (const zoom of [1, 0.6, 0.4]) {
      render([table(1, 0, 0), occupied(2, account())], zoom);
      const [free, busy] = tiles();
      expect([free.offsetWidth, free.offsetHeight]).toEqual([busy.offsetWidth, busy.offsetHeight]);
      const room = (tile: Element) => getComputedStyle(tile.querySelector('.cell-footer')!).paddingRight;
      expect(room(free)).withContext(`${zoom}`).toBe('0px');
      if (zoom > 0.4) expect(room(busy)).withContext(`${zoom}`).toBe(zoom === 1 ? '52px' : '56px');
    }
  });

  it('de lejos deja nombre, valor y estado, y cerca del límite no parpadea', () => {
    render([occupied(1, account({ to_deliver_count: 3 }))]);
    const level = () => {
      fixture.detectChanges();
      return fixture.nativeElement.querySelector('.floor-layer').getAttribute('data-detail');
    };
    expect(level()).toBe('full');
    map().zoom.set(0.4);
    expect(level()).toBe('far');
    const [tile] = tiles();
    const top = (part: string) => tile.querySelector(part)!.getBoundingClientRect().top;
    expect(text(tile.querySelector('.table-number'))).toBe('1');
    expect(tile.querySelector('.table-number')!.getBoundingClientRect().right).toBeLessThan(
      tile.querySelector('.headline')!.getBoundingClientRect().left,
    );
    expect(top('.status')).toBeLessThan(top('.headline'));
    for (const hidden of ['.time', '.account', '.notes']) {
      expect(getComputedStyle(tile.querySelector(hidden)!).display).withContext(hidden).toBe('none');
    }
    for (const zoom of [0.58, 0.56, 0.585, 0.55]) {
      map().zoom.set(zoom);
      expect(level()).withContext(`${zoom}`).toBe('far');
    }
    map().zoom.set(0.6);
    expect(level()).toBe('mid');
    // En el punto más lejano del nivel medio el estado se sigue leyendo.
    map().zoom.set(0.552);
    expect(level()).toBe('mid');
    render([occupied(1, account({ to_fire_count: 2 }))], 0.552);
    expect(level()).toBe('mid');
    const size = parseFloat(getComputedStyle(tiles()[0].querySelector('.status')!).fontSize) * 0.552;
    expect(size).toBeGreaterThanOrEqual(10);
  });

  it('dice qué mesa es aunque dos terminen en el mismo número', () => {
    const names = ['Mesa 12', 'Mesa 112', 'Terraza 4', 'PW-Mesa 2', 'Barra', 'Terraza cubierta piso dos'];
    render([
      ...names.map((name, i) => occupied(i + 1, account(), { name })),
      occupied(7, account(), { name: 'Mesa 5', zone: 'Salón' }),
      occupied(8, account(), { name: 'Mesa 5', zone: 'Terraza' }),
      // Libre ya dice su zona: no se repite.
      { ...table(9, 0, 300), name: 'mesa 5', zone: 'Patio' },
    ]);
    expect(tiles().map((tile) => ['.table-number', '.table-name'].map((part) => text(tile.querySelector(part))))).toEqual([
      ['12', ''], ['112', ''], ['4', 'Terraza 4'], ['2', 'PW-Mesa 2'], ['Barra', ''], ['TCP', 'Terraza cubierta piso dos'],
      ['5', 'Salón'], ['5', 'Terraza'], ['5', ''],
    ]);
    tiles().forEach((tile, i) => {
      const { name } = map().cells()[i].table;
      expect(tile.getAttribute('aria-label')).toContain(name);
      expect(tile.querySelector('.table-number')!.getAttribute('title')).toBe(name);
    });
    expect(tiles()[7].getAttribute('aria-label')).toContain('Zona: Terraza');
  });

  it('abre con la misma forma de cerca: franja, estado, valor, consumo, por persona y cliente', () => {
    render([occupied(1, account())], 0.6);
    expect(map().detail()).toBe('mid');
    for (const part of ['.table-number', '.time', '.status', '.headline', '.note:first-child', '.note:last-child', '.customer', '.crew']) {
      expect(tiles()[0].querySelector(part)!.getBoundingClientRect().width).withContext(part).toBeGreaterThan(0);
    }
  });

  it('los comensales por QR y el pago pendiente se ven en la franja', () => {
    const live = { active_devices: 3, payment_state: 'pending' } as unknown as AdminTablesLivePayload;
    fixture.componentRef.setInput('liveCounts', new Map([[10, live]]));
    render([occupied(1, account()), occupied(2, account())]);
    const [first, second] = tiles();
    expect(text(first.querySelector('.cell-strip .live'))).toBe('3');
    expect(first.querySelector('[title="Pago pendiente"]')).not.toBeNull();
    expect(second.querySelector('.live')).toBeNull();
  });

  it('la letra blanca de la franja se lee en todos los colores, claros, oscuros y de cualquier tema', () => {
    const luminance = (tile: Element, color: string) => {
      const probe = tile.appendChild(document.createElement('i'));
      probe.style.color = color;
      const paint = document.createElement('canvas').getContext('2d')!;
      paint.fillStyle = getComputedStyle(probe).color;
      paint.fillRect(0, 0, 1, 1);
      probe.remove();
      const [r, g, b] = Array.from(paint.getImageData(0, 0, 1, 1).data)
        .map((v) => v / 255)
        .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const contrast = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    const check = (theme: string) => {
      for (const tile of tiles()) {
        const at = `${theme}, ${tile.dataset['tone']}`;
        const letter = luminance(tile, 'var(--cell-strip-text)');
        expect(letter).withContext(at).toBeCloseTo(1, 2);
        // Donde va el tiempo, texto pequeño; arriba, solo el número grande.
        expect(contrast(letter, luminance(tile, 'var(--cell-strip)'))).withContext(at).toBeGreaterThanOrEqual(4.5);
        expect(contrast(letter, luminance(tile, 'var(--cell-strip-top)'))).withContext(at).toBeGreaterThanOrEqual(3);
      }
    };
    render([
      occupied(1, account({ in_kitchen_count: 1 })),
      occupied(2, account({ to_deliver_count: 1 })),
      occupied(3, account()),
      occupied(4, account({}, { payment_state: 'paid', balance_due: 0 })),
      occupied(5, account({}, { payment_state: 'credit' })),
      ...(['available', 'reserved', 'cleaning'] as const).map((status, i) => ({ ...table(6 + i, i * 174, 300), status })),
    ]);
    expect(new Set(tiles().map((tile) => tile.dataset['tone'])).size).toBe(8);
    const host = fixture.nativeElement as HTMLElement;
    const TONES = ['error', 'success', 'warning', 'info', 'purple-500', 'text-secondary'];
    const paintWith = (colors: string[], muted: string) => {
      TONES.forEach((name, i) => host.style.setProperty(`--color-${name}`, colors[i]));
      host.style.setProperty('--color-muted-rgb', muted);
    };
    paintWith(['#ef4444', '#22c55e', '#fb923c', '#3b82f6', '#a855f7', '#526072'], '148, 163, 184');
    check('claro');
    paintWith(['#ef4444', '#22c55e', '#fb923c', '#60a5fa', '#a855f7', '#9aa6b2'], '154, 166, 178');
    check('oscuro');
    paintWith(['#fca5a5', '#bef264', '#fde047', '#67e8f9', '#f0abfc', '#e2e8f0'], '226, 232, 240');
    check('tema muy claro');
  });

  it('la rueda acerca más que antes y desplazarse de lado no mueve el mapa', () => {
    render([table(1, 0, 0)]);
    viewport().dispatchEvent(new WheelEvent('wheel', { deltaY: -100, cancelable: true }));
    expect(map().zoom()).toBeCloseTo(Math.exp(0.3), 3);
    const zoom = map().zoom();
    viewport().dispatchEvent(new WheelEvent('wheel', { deltaX: 80, deltaY: 0, cancelable: true }));
    expect(map().zoom()).toBe(zoom);
  });

  describe('al soltar el mapa', () => {
    let frames: FrameRequestCallback[];
    const run = (count: number) => {
      let time = performance.now();
      for (let i = 0; i < count && frames.length; i++) frames.shift()!((time += 16));
    };

    beforeEach(() => {
      // Cinco mesas a lo ancho: hay mapa para recorrer.
      render([0, 1, 2, 3, 4].map((i) => table(i + 1, i * 900, 0)));
      map().panX.set(-2000);
      frames = [];
      spyOn(window, 'requestAnimationFrame').and.callFake((cb) => frames.push(cb));
      spyOn(window, 'cancelAnimationFrame').and.callFake(() => { frames = []; });
    });

    it('sigue al dedo 1 a 1, continúa un poco y se detiene solo', () => {
      reduceMotion(false);
      const start = map().panX();
      const clicked = jasmine.createSpy('tableClicked');
      map().tableClicked.subscribe(clicked);
      fling(tiles()[0]);
      expect(map().panX() - start).toBe(60);
      run(300);
      expect(map().panX() - start).toBeGreaterThan(250);
      expect(map().panX() - start).toBeLessThan(700);
      expect(frames.length).toBe(0);
      expect(map().isMoving()).toBeFalse();
      expect(clicked).not.toHaveBeenCalled();
    });

    it('un toque lo detiene sin abrir la mesa; el siguiente toque sí la abre', () => {
      reduceMotion(false);
      const clicked = jasmine.createSpy('tableClicked');
      map().tableClicked.subscribe(clicked);
      const tap = (t: number) => {
        fire(tiles()[0], 'pointerdown', 50, 50, t);
        fire(tiles()[0], 'pointerup', 50, 50, t + 20);
      };
      fling(viewport());
      run(3);
      tap(200);
      const stopped = map().panX();
      run(5);
      expect(map().panX()).toBe(stopped);
      expect(clicked).not.toHaveBeenCalled();
      tap(400);
      expect(clicked).toHaveBeenCalledTimes(1);
    });

    it('con el movimiento reducido se queda donde se soltó', () => {
      reduceMotion(true);
      const start = map().panX();
      fling(viewport());
      run(20);
      expect(map().panX() - start).toBe(60);
    });

    it('mover una mesa al editar no arrastra el mapa ni le da impulso', () => {
      reduceMotion(false);
      fixture.componentRef.setInput('editable', true);
      fixture.detectChanges();
      const moved = jasmine.createSpy('tablesRepositioned');
      map().tablesRepositioned.subscribe(moved);
      const start = map().panX();
      fling(tiles()[0]);
      run(20);
      expect(map().panX()).toBe(start);
      expect(moved).toHaveBeenCalledOnceWith({
        source: 'drag',
        positions: [{ id: 1, pos_x: Math.round(60 / FLOOR_DRAW_SCALE), pos_y: 0 }],
      });
    });

    it('el impulso se detiene al llegar al borde y las mesas siguen a la vista', () => {
      reduceMotion(false);
      map().panX.set(0);
      for (let i = 0; i < 6; i++) {
        fling(viewport());
        run(300);
      }
      const view = viewport().getBoundingClientRect();
      const first = tiles()[0].getBoundingClientRect();
      expect(first.left).toBeLessThanOrEqual(view.left + view.width / 2 + 1);
      expect(frames.length).toBe(0);
    });
  });

  describe('posiciones guardadas y encuadre', () => {
    const box = (tile: HTMLElement) => tile.getBoundingClientRect();

    it('se dibujan con más separación y sin encimarse, sin tocar sus valores', () => {
      render([table(1, 13, 7), table(2, 187, 7), table(3, 13, 147)]);
      const [a, b, c] = tiles().map(box);
      expect(b.left - a.left).toBeCloseTo(174 * FLOOR_DRAW_SCALE, 1);
      expect(c.top - a.top).toBeCloseTo(140 * FLOOR_DRAW_SCALE, 1);
      expect(b.left).toBeGreaterThan(a.right);
      expect(c.top).toBeGreaterThan(a.bottom);
      expect(map().cells().map(({ x, y }) => [x, y])).toEqual([[13, 7], [187, 7], [13, 147]]);
    });

    it('mover una mesa y devolverla no guarda nada, con cualquier acercamiento', () => {
      fixture.componentRef.setInput('editable', true);
      const moved = jasmine.createSpy('tablesRepositioned');
      map().tablesRepositioned.subscribe(moved);
      for (const zoom of [1, 0.73, 0.4]) {
        render([table(1, 13, 7), table(2, 187, 7)], zoom);
        const tile = tiles()[0];
        fire(tile, 'pointerdown', 100, 100, 0);
        fire(tile, 'pointermove', 163, 141, 16);
        fire(tile, 'pointermove', 100, 100, 32);
        fire(tile, 'pointerup', 100, 100, 40);
        expect(map().cells()[0]).toEqual(jasmine.objectContaining({ x: 13, y: 7 }));
      }
      expect(moved).not.toHaveBeenCalled();
    });

    it('un plano grande abre con todas las mesas a la vista', () => {
      fixture.componentRef.setInput(
        'tables',
        Array.from({ length: 100 }, (_, i) => table(i + 1, (i % 10) * 174, Math.floor(i / 10) * 140)),
      );
      fixture.detectChanges();
      const view = viewport().getBoundingClientRect();
      const inside = (r: DOMRect) =>
        r.left >= view.left && r.top >= view.top && r.right <= view.right && r.bottom <= view.bottom;
      expect(tiles().every((tile) => inside(box(tile)))).toBeTrue();
    });
  });

  // QUI-1391 — las flechas enfocan cada parte de las mesas.
  describe('flechas del teclado', () => {
    // Angular también pide cuadros: cada uno se cancela por su número.
    const frames = new Map<number, FrameRequestCallback>();
    let frameId = 0;
    let time: number;
    const run = (count = 60) => {
      for (let i = 0; i < count && frames.size; i++) {
        const due = Array.from(frames.values());
        frames.clear();
        time += 16;
        due.forEach((cb) => cb(time));
      }
      fixture.detectChanges();
    };
    const key = (name: string, target: Element = document.body, init: KeyboardEventInit = {}) => {
      const ev = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init });
      target.dispatchEvent(ev);
      fixture.detectChanges();
      return ev;
    };
    const view = () => ({ x: map().panX(), y: map().panY(), zoom: map().zoom() });
    /** Lo que de verdad está pintado. */
    const painted = () => {
      const m = new DOMMatrix(getComputedStyle(fixture.nativeElement.querySelector('.floor-layer')).transform);
      return { x: m.e, y: m.f, zoom: m.a };
    };
    /** Mesas completas a la vista. */
    const inView = () => {
      const v = viewport().getBoundingClientRect();
      return map().cells().filter((_, i) => {
        const r = tiles()[i].getBoundingClientRect();
        return r.left >= v.left - 1 && r.right <= v.right + 1 && r.top >= v.top - 1 && r.bottom <= v.bottom + 1;
      }).map((cell) => cell.table.id);
    };
    const extra: HTMLElement[] = [];
    const append = (html: string): HTMLElement => {
      const holder = document.createElement('div');
      holder.innerHTML = html;
      document.body.appendChild(holder);
      extra.push(holder);
      return holder.firstElementChild as HTMLElement;
    };

    beforeEach(() => {
      // Al frente y con tamaño fijo, sin depender de la página de pruebas.
      const host = fixture.nativeElement as HTMLElement;
      Object.assign(host.style, { position: 'fixed', top: '0', left: '0', width: '700px', zIndex: '99999' });
      host.style.setProperty('--floor-map-height', '400px');
      // 6 × 4 mesas, numeradas por fila.
      render(Array.from({ length: 24 }, (_, i) => table(i + 1, (i % 6) * 174, Math.floor(i / 6) * 140)));
      frames.clear();
      time = performance.now();
      spyOn(window, 'requestAnimationFrame').and.callFake((cb) => {
        frames.set(++frameId, cb);
        return frameId;
      });
      spyOn(window, 'cancelAnimationFrame').and.callFake((id) => { frames.delete(id); });
    });

    afterEach(() => extra.splice(0).forEach((el) => el.remove()));

    const whole = () => {
      map().resetView();
      run();
      return view();
    };

    it('acerca a la mitad, se combina, pasa al otro lado con igual acercamiento y Escape vuelve a todo', () => {
      reduceMotion(false);
      const start = whole();
      expect(inView().length).toBe(24);
      expect(key('ArrowUp').defaultPrevented).toBeTrue();
      run();
      expect(map().zoom()).toBeGreaterThanOrEqual(start.zoom * 1.39);
      expect(inView()).toEqual(jasmine.arrayContaining([3, 4, 9, 10]));
      key('ArrowRight');
      run();
      expect(inView()).toEqual(jasmine.arrayContaining([4, 5, 6, 10, 11, 12]));
      const { zoom } = view();
      key('ArrowDown');
      run();
      expect(map().zoom()).toBe(zoom);
      expect(inView()).toEqual(jasmine.arrayContaining([16, 17, 18, 22, 23, 24]));
      key('Escape');
      run();
      expect(view()).toEqual(start);
    });

    it('viaja en unos 320 ms, mueve y acerca a la vez y no se pasa del destino', () => {
      reduceMotion(false);
      const from = whole();
      key('ArrowRight');
      const to = view();
      expect(painted().zoom).toBeCloseTo(from.zoom, 4);
      let last = 0;
      let count = 0;
      while (frames.size) {
        run(1);
        count++;
        const now = painted();
        const part = (now.zoom - from.zoom) / (to.zoom - from.zoom);
        expect((now.x - from.x) / (to.x - from.x)).toBeCloseTo(part, 2);
        expect(part).toBeGreaterThanOrEqual(last - 0.001);
        expect(part).toBeLessThanOrEqual(1.001);
        last = part;
      }
      expect(count * 16).toBeGreaterThanOrEqual(250);
      expect(count * 16).toBeLessThanOrEqual(350);
      expect(painted().x).toBeCloseTo(to.x, 1);
      expect(map().isMoving()).toBeFalse();
    });

    it('otra flecha a mitad del viaje cambia de rumbo desde donde va, directo al último destino', () => {
      reduceMotion(false);
      whole();
      key('ArrowUp');
      run();
      key('ArrowRight');
      run();
      const corner = view();
      whole();
      key('ArrowUp');
      run(5);
      const before = painted();
      key('ArrowRight');
      expect(painted()).toEqual(before);
      expect(frames.size).toBe(1);
      run(1);
      expect(Math.abs(painted().x - before.x)).toBeLessThan(80);
      run();
      expect(painted().x).toBeCloseTo(corner.x, 1);
      expect(painted().zoom).toBeCloseTo(corner.zoom, 4);
    });

    it('tocar el mapa a mitad del viaje lo deja donde se ve, sin abrir la mesa', () => {
      reduceMotion(false);
      const clicked = jasmine.createSpy('tableClicked');
      map().tableClicked.subscribe(clicked);
      whole();
      key('ArrowUp');
      run(5);
      const seen = painted();
      fire(tiles()[0], 'pointerdown', 50, 50, 0);
      fire(tiles()[0], 'pointerup', 50, 50, 20);
      fixture.detectChanges();
      expect(frames.size).toBe(0);
      expect(painted().x).toBeCloseTo(seen.x, 1);
      expect(map().zoom()).toBeCloseTo(seen.zoom, 4);
      expect(clicked).not.toHaveBeenCalled();
    });

    it('con el movimiento reducido cambia de vista sin animación', () => {
      reduceMotion(true);
      const start = whole();
      key('ArrowDown');
      expect(frames.size).toBe(0);
      expect(painted().zoom).toBeGreaterThan(start.zoom);
      expect(map().isMoving()).toBeFalse();
    });

    it('en un campo, una lista, un menú o con una ventana abierta hacen lo de siempre', () => {
      reduceMotion(true);
      const start = whole();
      const ignored = (target?: Element, init?: KeyboardEventInit) => {
        for (const name of ['ArrowUp', 'ArrowLeft', 'Escape']) {
          expect(key(name, target, init).defaultPrevented).withContext(target?.outerHTML ?? name).toBeFalse();
        }
        expect(view()).toEqual(start);
      };
      ignored(append('<input type="search">'));
      ignored(append('<select><option>1</option></select>'));
      ignored(append('<div contenteditable="true">x</div>'));
      ignored(document.body, { ctrlKey: true });
      const layers = [
        '<div data-vendix-modal-wrapper>x</div>',
        '<div role="menu">x</div>',
        '<div class="user-dropdown-container open">x</div>',
        '<div class="options-dropdown-content actions-dropdown">x</div>',
        '<div style="position:fixed;inset:0;z-index:100000">x</div>',
      ];
      for (const html of layers) {
        const layer = append(html);
        ignored();
        layer.remove();
      }
      // Un menú cerrado que sigue en la página no estorba.
      append('<div role="menu" style="display:none">x</div>');
      expect(key('ArrowUp').defaultPrevented).toBeTrue();
      expect(view()).not.toEqual(start);
    });

    it('con el foco en una pestaña, ← y → son de ella; ↑, ↓ y Escape llegan al plano', () => {
      reduceMotion(true);
      const start = whole();
      const tab = append('<button role="tab">x</button>');
      for (const name of ['ArrowLeft', 'ArrowRight']) {
        expect(key(name, tab).defaultPrevented).withContext(name).toBeFalse();
      }
      expect(view()).toEqual(start);
      expect(key('ArrowUp', tab).defaultPrevented).toBeTrue();
      expect(view()).not.toEqual(start);
      key('Escape', tab);
      expect(view()).toEqual(start);
    });

    it('con el foco en otra lista que se desplaza, la flecha es de ella; si no tiene a dónde, del plano', () => {
      reduceMotion(true);
      const start = whole();
      const list = append(
        '<div style="height: 60px; width: 200px; overflow-y: auto"><button type="button">Orden</button><p style="height: 400px; margin: 0"></p></div>',
      );
      const order = list.querySelector('button')!;
      for (const name of ['ArrowUp', 'ArrowDown']) expect(key(name, order).defaultPrevented).withContext(name).toBeFalse();
      expect(view()).toEqual(start);
      expect(key('ArrowRight', order).defaultPrevented).toBeTrue();
      key('Escape', order);
      expect(view()).toEqual(start);
      list.querySelector('p')!.remove();
      expect(key('ArrowDown', order).defaultPrevented).toBeTrue();
      expect(view()).not.toEqual(start);
    });

    it('al llegar por un enlace del menú lateral, aunque el menú se desplace, las flechas mueven el mapa', () => {
      reduceMotion(true);
      const start = whole();
      const menu = append(
        '<app-sidebar><nav style="display: block; height: 60px; width: 200px; overflow-y: auto"><a href="#" tabindex="0">Mesas</a><p style="height: 400px; margin: 0"></p></nav></app-sidebar>',
      );
      const nav = menu.querySelector('nav')!;
      expect(nav.scrollHeight).toBeGreaterThan(nav.clientHeight);
      const link = menu.querySelector('a')!;
      link.focus();
      expect(document.activeElement).toBe(link);
      for (const name of ['ArrowDown', 'ArrowUp']) {
        expect(key(name, link).defaultPrevented).withContext(name).toBeTrue();
        expect(view()).withContext(name).not.toEqual(start);
        key('Escape', link);
        expect(view()).withContext(name).toEqual(start);
      }
    });

    it('tocar el plano, en el fondo o en una mesa, suelta el foco de lo que se usó antes', () => {
      whole();
      const tab = append('<button role="tab">x</button>');
      for (const target of [viewport(), tiles()[0]]) {
        tab.focus();
        expect(document.activeElement).toBe(tab);
        fire(target, 'pointerdown', 50, 50, 0);
        fire(target, 'pointerup', 50, 50, 20);
        expect(document.activeElement).toBe(document.body);
      }
    });

    it('con las notificaciones abiertas no mueve el mapa, y Escape solo las cierra', () => {
      reduceMotion(true);
      key('ArrowUp');
      const before = view();
      const bell = TestBed.createComponent(NotificationsDropdownComponent);
      // TestBed quita de la página el componente anterior al crear otro.
      document.body.appendChild(fixture.nativeElement);
      extra.push(fixture.nativeElement);
      fixture.detectChanges();
      bell.detectChanges();
      const button = bell.nativeElement.querySelector('.notif-trigger') as HTMLElement;
      button.click();
      bell.detectChanges();
      for (const name of ['ArrowDown', 'ArrowRight']) {
        expect(key(name).defaultPrevented).withContext(name).toBeFalse();
      }
      key('Escape', button);
      expect(bell.componentInstance.isOpen()).toBeFalse();
      expect(view()).toEqual(before);
      bell.detectChanges();
      key('ArrowDown', button);
      expect(view()).not.toEqual(before);
      bell.destroy();
    });

    it('sin el plano a la vista, la página se desplaza como siempre', () => {
      reduceMotion(true);
      const start = whole();
      fixture.nativeElement.style.display = 'none';
      expect(key('ArrowDown').defaultPrevented).toBeFalse();
      fixture.nativeElement.style.display = '';
      fixture.nativeElement.style.top = '-350px';
      expect(key('ArrowDown').defaultPrevented).toBeFalse();
      expect(view()).toEqual(start);
    });

    it('sostener la tecla no encadena viajes ni desplaza la página; Enter sigue abriendo la mesa enfocada', () => {
      reduceMotion(true);
      whole();
      const clicked = jasmine.createSpy('tableClicked');
      map().tableClicked.subscribe(clicked);
      key('ArrowUp', tiles()[0]);
      const once = view();
      expect(key('ArrowUp', tiles()[0], { repeat: true }).defaultPrevented).toBeTrue();
      expect(view()).toEqual(once);
      key('Enter', tiles()[0]);
      expect(clicked).toHaveBeenCalledOnceWith(jasmine.objectContaining({ id: 1 }));
    });

    it('tras moverlo a mano, la flecha parte de lo que se ve y conserva el acercamiento', () => {
      reduceMotion(true);
      map().zoom.set(1);
      map().panX.set(-20);
      map().panY.set(-20);
      key('ArrowRight');
      expect(map().zoom()).toBe(1);
      expect(map().panX()).toBeLessThan(-20);
      expect(inView().length).toBeGreaterThan(0);
    });

    it('tras arrastrar el plano completo sin acercarlo, ↑ conserva las columnas que se ven', () => {
      reduceMotion(true);
      const start = whole();
      fire(viewport(), 'pointerdown', 690, 390, 0);
      fire(viewport(), 'pointermove', 500, 390, 100);
      fire(viewport(), 'pointermove', 360, 390, 200);
      fire(viewport(), 'pointerup', 360, 390, 600);
      fixture.detectChanges();
      run();
      expect(map().zoom()).toBe(start.zoom);
      const top = inView().filter((id) => id <= 6);
      expect(top).toContain(6);
      expect(top).not.toContain(1);
      key('ArrowUp');
      expect(map().zoom()).toBeGreaterThanOrEqual(start.zoom * 1.39);
      expect(inView()).toEqual(jasmine.arrayContaining([4, 5, 6, 10, 11, 12]));
    });

    it('en un salón incompleto, ↓ → ↑ no acerca de más: recuerda la flecha anterior', () => {
      reduceMotion(true);
      fixture.nativeElement.style.width = '560px';
      fixture.nativeElement.style.setProperty('--floor-map-height', '480px');
      render([0, 1, 2, 3].map((i) => table(i + 1, i * 174, 0)).concat(table(5, 0, 140)));
      whole();
      key('ArrowDown');
      const { zoom, y } = view();
      key('ArrowRight');
      expect(map().panY()).toBeGreaterThan(y + 20);
      expect(inView()).toEqual(jasmine.arrayContaining([1, 2]));
      key('ArrowUp');
      expect(map().zoom()).toBeCloseTo(zoom, 6);
      expect(inView()).toEqual(jasmine.arrayContaining([1, 2]));
    });

    it('las mitades salen de las mesas visibles, y al editar no mueve ninguna', () => {
      reduceMotion(true);
      fixture.componentRef.setInput('editable', true);
      const moved = jasmine.createSpy('tablesRepositioned');
      map().tablesRepositioned.subscribe(moved);
      render([table(7, 0, 0), table(8, 0, 140), table(9, 1000, 900)]);
      whole();
      key('ArrowDown');
      expect(inView()).toEqual([9]);
      key('ArrowUp');
      expect(inView()).toEqual([7, 8]);
      expect(map().cells().map(({ x, y }) => [x, y])).toEqual([[0, 0], [0, 140], [1000, 900]]);
      expect(moved).not.toHaveBeenCalled();
    });

    it('parte de lo que se ve aunque Tab haya desplazado el recuadro', () => {
      reduceMotion(true);
      map().zoom.set(1);
      fixture.detectChanges();
      viewport().scrollLeft = 300;
      const scrolled = viewport().scrollLeft;
      expect(scrolled).toBeGreaterThan(0);
      key('ArrowDown');
      expect(viewport().scrollLeft).toBe(0);
      expect(inView().length).toBeGreaterThan(0);
    });

    // QUI-1390 — el buscador y las flechas comparten el mapa.
    it('tras buscar una mesa las flechas siguen desde ella; Escape cierra la búsqueda y vuelve a la vista de antes', () => {
      reduceMotion(true);
      const before = whole();
      const field = fixture.nativeElement.querySelector('app-table-floor-search input') as HTMLInputElement;
      field.focus();
      field.value = '9';
      field.dispatchEvent(new Event('input'));
      fixture.detectChanges();
      jasmine.clock().tick(600);
      fixture.detectChanges();
      const found = view();
      expect(found).not.toEqual(before);
      // Escribiendo, las flechas son del buscador.
      key('ArrowRight', field);
      expect(view()).toEqual(found);
      key('Enter', field);
      const chosen = view();
      expect(key('ArrowRight', document.activeElement!).defaultPrevented).toBeTrue();
      const moved = view();
      expect(moved).not.toEqual(chosen);
      // Un cambio de tamaño ya no la devuelve a la mesa buscada.
      window.dispatchEvent(new Event('resize'));
      fixture.detectChanges();
      expect(view()).toEqual(moved);
      key('Escape');
      expect(field.value).toBe('');
      expect(view()).toEqual(before);
    });
  });

  describe('buscador (QUI-1390)', () => {
    let frames: Map<number, FrameRequestCallback>;
    let time: number;
    /** Cuadros de 16 ms; Angular también pide los suyos. */
    const run = (count: number) => {
      for (let i = 0; i < count; i++) {
        const due = [...frames.values()];
        frames.clear();
        time += 16;
        due.forEach((frame) => frame(time));
      }
      fixture.detectChanges();
    };
    const field = () => fixture.nativeElement.querySelector('app-table-floor-search input') as HTMLInputElement;
    const rows = () =>
      Array.from(fixture.nativeElement.querySelectorAll('app-table-floor-search .row') as NodeListOf<HTMLElement>);
    const focused = () => tiles().filter((tile) => tile.classList.contains('is-focused')).map((t) => t.dataset['tableId']);
    const write = (value: string, wait = 600) => {
      field().focus();
      field().value = value;
      field().dispatchEvent(new Event('input'));
      fixture.detectChanges();
      jasmine.clock().tick(wait);
      fixture.detectChanges();
    };
    const key = (el: EventTarget, name: string) => {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
      fixture.detectChanges();
    };
    const view = () => ({ x: map().panX(), y: map().panY(), zoom: map().zoom() });
    const centerOf = (id: number) => {
      const box = tiles().find((tile) => tile.dataset['tableId'] === String(id))!.getBoundingClientRect();
      const area = viewport().getBoundingClientRect();
      return { x: box.left + box.width / 2 - area.left, y: box.top + box.height / 2 - area.top, box, area };
    };
    let screenHeight: number;
    /**
     * Plano de ese tamaño, en la esquina, encima de todo y todo a la vista: no
     * depende de la ventana ni de lo que dejaron otras pruebas en la página.
     */
    const sized = (width: number, height: number) => {
      const host = fixture.nativeElement as HTMLElement;
      host.style.cssText =
        `display:block;position:fixed;top:0;left:0;z-index:2147483647;width:${width}px;--floor-map-height:${height}px`;
      return host;
    };
    const salon = (count: number) =>
      Array.from({ length: count }, (_, i) => table(i + 1, (i % 10) * 174, Math.floor(i / 10) * 140));

    beforeEach(() => {
      screenHeight = 5000;
      spyOnProperty(VisualViewport.prototype, 'height', 'get').and.callFake(() => screenHeight);
      sized(1000, 600);
      let nextId = 1;
      frames = new Map();
      time = performance.now();
      spyOn(window, 'requestAnimationFrame').and.callFake((cb) => {
        frames.set(nextId, cb);
        return nextId++;
      });
      spyOn(window, 'cancelAnimationFrame').and.callFake((id) => { frames.delete(id); });
    });

    it('«12» viaja a la Mesa 12, la resalta y deja la 112 y la 120 en la lista', () => {
      reduceMotion(false);
      render(salon(120), 0.6);
      const before = view();
      // Con varias coincidencias espera más: alcanza a llegar la tecla siguiente.
      write('1', 400);
      expect(focused()).toEqual([]);
      write('12', 400);
      expect(rows().map((row) => text(row.querySelector('b')))).toEqual(['Mesa 12', 'Mesa 120', 'Mesa 112']);
      run(5);
      expect(view()).toEqual(before);

      jasmine.clock().tick(200);
      fixture.detectChanges();
      expect(focused()).toEqual(['12']);
      run(60);
      expect(map().isMoving()).toBeFalse();
      expect(map().zoom()).toBeGreaterThanOrEqual(0.6);
      const { x, box, area } = centerOf(12);
      expect(Math.abs(x - area.width / 2)).toBeLessThan(area.width / 2);
      expect(box.top).toBeGreaterThanOrEqual(area.top);
      expect(box.bottom).toBeLessThanOrEqual(area.bottom);
      const panel = fixture.nativeElement.querySelector('app-table-floor-search').getBoundingClientRect() as DOMRect;
      expect(box.left >= panel.right || box.top >= panel.bottom).toBeTrue();
    });

    it('de viaje solo mueve la capa; tocar el mapa lo detiene ahí sin abrir la mesa', () => {
      reduceMotion(false);
      render(salon(100), 0.6);
      const clicked = jasmine.createSpy('tableClicked');
      map().tableClicked.subscribe(clicked);
      const layer = fixture.nativeElement.querySelector('.floor-layer') as HTMLElement;
      const start = layer.style.transform;
      write('88');
      // Las señales ya tienen el destino: en el camino la plantilla no se revisa.
      const goal = view();
      expect(layer.style.transform).toBe(start);
      run(6);
      expect(layer.style.transform).not.toBe(start);
      expect(view()).toEqual(goal);
      fire(tiles()[0], 'pointerdown', 50, 50, 10);
      fire(tiles()[0], 'pointerup', 50, 50, 20);
      const stopped = view();
      expect(stopped).not.toEqual(goal);
      expect(stopped.zoom).toBeGreaterThan(0.6);
      run(30);
      expect(view()).toEqual(stopped);
      expect(clicked).not.toHaveBeenCalled();
      expect(focused()).toEqual(['88']);
    });

    it('en celular la mesa enfocada queda completa debajo de la lista, también en la primera fila', () => {
      reduceMotion(true);
      const host = sized(340, 560);
      render(salon(30), 0.6);
      for (const id of [2, 29]) {
        write(String(id));
        const { box, area } = centerOf(id);
        const panel = host.querySelector('app-table-floor-search')!.getBoundingClientRect();
        expect(focused()).toEqual([String(id)]);
        expect(box.top).toBeGreaterThanOrEqual(panel.bottom + 7);
        expect(box.left).toBeGreaterThanOrEqual(area.left);
        expect(box.right).toBeLessThanOrEqual(area.right);
      }
    });

    describe('con el teclado del celular', () => {
      let page: HTMLElement;
      const resize = (height: number) => {
        screenHeight = height;
        window.visualViewport!.dispatchEvent(new Event('resize'));
        fixture.detectChanges();
      };
      const expectClear = (id: number, top: number) => {
        const { box } = centerOf(id);
        const panel = fixture.nativeElement.querySelector('app-table-floor-search').getBoundingClientRect() as DOMRect;
        expect(focused()).toEqual([String(id)]);
        expect(panel.top).toBeGreaterThanOrEqual(top);
        expect(box.top).toBeGreaterThanOrEqual(panel.bottom);
        expect(box.bottom).toBeLessThanOrEqual(screenHeight);
      };
      /** Celular de 844 px: cabecera de 72, barras de 198 y el plano desde 270. */
      const phone = (bars: 'static' | 'sticky') => {
        reduceMotion(true);
        screenHeight = 844;
        spyOnProperty(window, 'innerHeight', 'get').and.returnValue(844);
        const host = fixture.nativeElement as HTMLElement;
        page = document.createElement('div');
        page.style.cssText = 'position:fixed;top:72px;left:0;width:358px;height:772px;overflow:hidden auto';
        page.innerHTML = `<div style="position:${bars};top:0;height:198px;z-index:9"></div>`;
        host.style.cssText = 'display:block;--floor-map-height:560px';
        host.replaceWith(page);
        page.appendChild(host);
        render(salon(30), 0.6);
      };
      afterEach(() => page.remove());

      it('el plano sube, la mesa queda entera y al cerrarlo todo vuelve', () => {
        phone('static');
        field().focus();
        resize(400);
        write('2');
        expect(viewport().getBoundingClientRect().top).toBeCloseTo(72, 0);
        expectClear(2, 72);
        expect(map().listRoom()).toBeGreaterThan(0);
        key(field(), 'Enter');
        resize(844);
        expect(viewport().getBoundingClientRect().top).toBeCloseTo(270, 0);
        expect(page.scrollTop).toBe(0);
        expectClear(2, 270);
      });

      it('con barras fijas encima tampoco se tapa, y la lista cede su lugar', () => {
        phone('sticky');
        field().focus();
        for (const height of [400, 450, 490]) {
          resize(height);
          write('2');
          expectClear(2, 270);
          expect(map().listRoom()).toBe(0);
        }
        resize(844);
        expect(map().listRoom()).toBeGreaterThan(0);
        expectClear(2, 270);
      });
    });

    it('en pantalla media la mesa de la esquina tampoco queda bajo la lista', () => {
      reduceMotion(true);
      const host = sized(740, 752);
      render(salon(16), 0.6);
      write('1');
      expect(rows().length).toBe(8);
      expect(focused()).toEqual(['1']);
      const { box, area } = centerOf(1);
      const panel = host.querySelector('app-table-floor-search')!.getBoundingClientRect();
      expect(box.left >= panel.right || box.top >= panel.bottom).toBeTrue();
      expect(box.right).toBeLessThanOrEqual(area.right);
      expect(box.bottom).toBeLessThanOrEqual(area.bottom);
    });

    it('después de enfocar, arrastrar, acercar o actualizar las mesas no hace saltar el mapa', () => {
      reduceMotion(true);
      sized(340, 560);
      const tables = salon(30);
      render(tables, 0.6);
      write('2');
      const at = view();
      // El enfoque la baja más que el límite normal (la mitad del plano).
      expect(at.y).toBeGreaterThan(viewport().clientHeight / 2);
      fire(viewport(), 'pointerdown', 100, 300, 0);
      fire(viewport(), 'pointermove', 100, 290, 16);
      expect(view().y).toBeCloseTo(at.y - 10, 3);
      // Hacia afuera no se aleja más del límite.
      fire(viewport(), 'pointermove', 100, 400, 32);
      expect(view().y).toBeLessThanOrEqual(at.y);
      fire(viewport(), 'pointerup', 100, 400, 500);

      write('');
      write('2');
      const { x, y } = view();
      const rect = viewport().getBoundingClientRect();
      viewport().dispatchEvent(new WheelEvent('wheel', { deltaY: -10, clientX: rect.left + x, clientY: rect.top + y }));
      expect(view().zoom).toBeGreaterThan(1);
      expect(view().y).toBeCloseTo(y, 1);

      write('');
      write('2');
      const held = view();
      write('2x');
      expect(focused()).toEqual([]);
      fixture.componentRef.setInput('tables', tables.map((t) => ({ ...t })));
      fixture.detectChanges();
      expect(view()).toEqual(held);
    });

    it('la mesa enfocada conserva su «⋯», y Escape cierra primero el menú (QUI-1389)', () => {
      reduceMotion(true);
      // Bajo, para que el punto que se mide esté dentro de cualquier ventana.
      sized(740, 360);
      fixture.componentRef.setInput('actionTableIds', new Set([4]));
      render(salon(20), 0.6);
      const actions = jasmine.createSpy('tableActions');
      map().tableActions.subscribe(actions);
      write('4');
      const at = view();
      const button = tiles().find((t) => t.classList.contains('is-focused'))!.querySelector('.cell-actions') as HTMLElement;
      const box = button.getBoundingClientRect();
      expect(button.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))).toBeTrue();
      button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1 }));
      button.click();
      expect(actions).toHaveBeenCalledOnceWith({ table: jasmine.objectContaining({ id: 4 }), anchor: button });
      const menu = document.createElement('div');
      menu.setAttribute('role', 'menu');
      document.body.appendChild(menu);
      key(document, 'Escape');
      menu.remove();
      expect(focused()).toEqual(['4']);
      expect(view()).toEqual(at);
      key(document, 'Escape');
      expect(focused()).toEqual([]);
    });

    it('«consumidor final» encuentra las cuentas sin cliente, como se lee en la mesa', () => {
      reduceMotion(true);
      render([
        occupied(1, account(), {}, { customer_label: null }),
        occupied(2, account(), {}, { customer_label: null }),
        occupied(3, account()),
      ]);
      write('consumidor final');
      expect(rows().map((row) => text(row.querySelector('b')))).toEqual(['Mesa 1', 'Mesa 2']);
    });

    it('la X y Escape devuelven la vista de antes', () => {
      reduceMotion(true);
      render(salon(100), 0.6);
      const before = view();
      write('45');
      expect(view()).not.toEqual(before);
      key(document, 'Escape');
      expect(view()).toEqual(before);
      expect(focused()).toEqual([]);
      expect(field().value).toBe('');

      write('45');
      write('46');
      (fixture.nativeElement.querySelector('app-table-floor-search .clear') as HTMLElement).click();
      fixture.detectChanges();
      expect(view()).toEqual(before);
    });

    it('con una ventana abierta Escape no cierra la búsqueda', () => {
      reduceMotion(true);
      render(salon(20), 0.6);
      write('4');
      const dialog = document.createElement('div');
      dialog.setAttribute('aria-modal', 'true');
      document.body.appendChild(dialog);
      key(document, 'Escape');
      dialog.remove();
      expect(focused()).toEqual(['4']);
    });

    it('sin coincidencias lo dice y el mapa no se mueve', () => {
      reduceMotion(true);
      render(salon(20), 0.6);
      const before = view();
      write('zzz');
      expect(text(fixture.nativeElement.querySelector('app-table-floor-search .none'))).toBe('Ninguna mesa coincide');
      expect(view()).toEqual(before);
    });

    it('por mesero salen sus mesas con estado y saldo; flechas y Enter llevan a una y otro Enter la abre', () => {
      reduceMotion(true);
      const ana = { waiter: { id: 9, first_name: 'Ana', last_name: '' } };
      render([
        occupied(12, account(), {}, ana),
        occupied(4, account({}, { balance_due: 0, payment_state: 'paid' }), {}, ana),
        occupied(7, account()),
        table(9, 0, 300),
      ]);
      const before = view();
      write('mesero ana');
      expect(rows().length).toBe(2);
      write('ana');
      expect(rows().map((row) => ['b', '.who > span', 'strong'].map((part) => text(row.querySelector(part))))).toEqual([
        ['Mesa 4', 'Pagada · mesero Ana', 'Pagada'],
        ['Mesa 12', 'Para cobrar · mesero Ana', '$48.000'],
      ]);
      expect(view()).toEqual(before);
      expect(focused()).toEqual([]);

      const clicked = jasmine.createSpy('tableClicked');
      map().tableClicked.subscribe(clicked);
      key(field(), 'ArrowDown');
      expect(rows()[1].getAttribute('aria-selected')).toBe('true');
      expect(view()).toEqual(before);
      key(field(), 'Enter');
      expect(focused()).toEqual(['12']);
      expect(clicked).not.toHaveBeenCalled();
      const tile = tiles().find((t) => t.classList.contains('is-focused'))!;
      expect(document.activeElement).toBe(tile);
      key(tile, 'Enter');
      expect(clicked).toHaveBeenCalledOnceWith(jasmine.objectContaining({ id: 12 }));
    });

    it('sin permiso para ver montos la lista no los muestra', () => {
      reduceMotion(true);
      render([occupied(1, account({}, null)), occupied(2, account({}, null))]);
      write('mesa');
      expect(rows().length).toBe(2);
      expect(fixture.nativeElement.querySelector('app-table-floor-search strong')).toBeNull();
      expect(text(rows()[0])).not.toContain('$');
    });

    it('la mesa enfocada cambia de estado sin perder el enfoque ni mover el mapa', () => {
      reduceMotion(true);
      const tables = salon(30);
      render(tables, 0.6);
      write('17');
      const at = view();
      fixture.componentRef.setInput('tables', tables.map((t) => (t.id === 17 ? { ...t, status: 'cleaning' as const } : { ...t })));
      fixture.detectChanges();
      expect(focused()).toEqual(['17']);
      expect(view()).toEqual(at);
      expect(rows()[0].dataset['tone']).toBe('cleaning');
    });

    it('al editar el plano encuentra la mesa sin moverla de lugar', () => {
      reduceMotion(true);
      fixture.componentRef.setInput('editable', true);
      const moved = jasmine.createSpy('tablesRepositioned');
      map().tablesRepositioned.subscribe(moved);
      render(salon(30), 0.6);
      write('17');
      expect(focused()).toEqual(['17']);
      expect(map().cells()[16]).toEqual(jasmine.objectContaining({ x: 6 * 174, y: 140 }));
      expect(moved).not.toHaveBeenCalled();
    });

    it('«Encuadrar» viaja con el mismo movimiento', () => {
      reduceMotion(false);
      render(salon(100), 1);
      const layer = fixture.nativeElement.querySelector('.floor-layer') as HTMLElement;
      const start = layer.style.transform;
      map().resetView();
      run(3);
      const midway = layer.style.transform;
      expect(midway).not.toBe(start);
      run(60);
      expect(layer.style.transform).not.toBe(midway);
      expect(map().zoom()).toBeLessThan(0.6);
      expect(map().isMoving()).toBeFalse();
    });
  });
});

// T137 — el plano abre como lo deja «Encuadrar»: todas las mesas a la vista y centradas.
describe('TableFloorMapComponent al abrir', () => {
  const PLACES: Record<string, (i: number, columns: number) => [number | null, number | null]> = {
    'ubicadas a mano': (i, columns) => [13 + (i % columns) * 190 + (i % 3) * 5, 7 + Math.floor(i / columns) * 155],
    'sin ubicar': () => [null, null],
    mezcladas: (i, columns) => (i % 3 === 0 ? [null, null] : [(i % columns) * 174, Math.floor(i / columns) * 140]),
  };

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [TableFloorMapComponent],
      providers: [
        provideZonelessChangeDetection(),
        ...DATA_PROVIDERS,
        { provide: AdminTablesSseService, useValue: { paidSessionIds: signal(new Set()) } },
        { provide: TablesService, useValue: jasmine.createSpyObj('TablesService', ['releaseTable']) },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
        { provide: AuthFacade, useValue: { userPermissions: signal<string[]>([]) } },
      ],
    }).compileComponents();
  });

  /** Ancho y alto del plano en celular, tableta y computador. */
  const SCREENS = [[390, 572], [820, 908], [1440, 628], [1920, 808]] as const;
  const viewOf = (map: TableFloorMapComponent) => ({ x: map.panX(), y: map.panY(), zoom: map.zoom() });
  const mount = (tables: Table[], [width, height]: readonly [number, number], editable = false) => {
    const fixture = TestBed.createComponent(TableFloorMapComponent);
    const host = fixture.nativeElement as HTMLElement;
    host.style.cssText = `display:block;position:fixed;top:0;left:0;width:${width}px;max-width:none;--floor-map-height:${height}px`;
    fixture.componentRef.setInput('editable', editable);
    fixture.componentRef.setInput('tables', tables);
    fixture.detectChanges();
    const map = fixture.componentInstance;
    return {
      fixture,
      host,
      map,
      show: (next: Table[]) => {
        fixture.componentRef.setInput('tables', next);
        fixture.detectChanges();
      },
      /** Lo que de verdad está pintado. */
      painted: () => {
        const m = new DOMMatrix(getComputedStyle(host.querySelector('.floor-layer')!).transform);
        return { x: m.e, y: m.f, zoom: m.a };
      },
      /** La vista en la que «Encuadrar» deja estas mesas en este tamaño. */
      framed: () => {
        const { clientWidth, clientHeight } = host.querySelector('.floor-viewport')!;
        const other = mount(map.tables(), [clientWidth, clientHeight], editable);
        other.map.zoom.set(2);
        other.map.panX.set(-500);
        other.map.resetView();
        const view = viewOf(other.map);
        other.fixture.destroy();
        // Crear otro plano saca este de la página.
        document.body.appendChild(host);
        return view;
      },
    };
  };
  const grid = (count: number, columns = 6) =>
    Array.from({ length: count }, (_, i) => table(i + 1, (i % columns) * 174, Math.floor(i / columns) * 140));
  /** El aviso de tamaño llega después de dibujar. */
  const resized = () => new Promise<void>((done) => setTimeout(done, 60));
  const expectView = (actual: ReturnType<typeof viewOf>, expected: ReturnType<typeof viewOf>, at = '') => {
    expect(actual.x).withContext(`x ${at}`).toBeCloseTo(expected.x, 1);
    expect(actual.y).withContext(`y ${at}`).toBeCloseTo(expected.y, 1);
    expect(actual.zoom).withContext(`acercamiento ${at}`).toBeCloseTo(expected.zoom, 4);
  };

  for (const [name, placeOf] of Object.entries(PLACES)) {
    for (const count of [1, 4, 30, 168]) {
      it(`${count} mesas ${name}: abre igual que «Encuadrar», sin animación y sin montar una mesa sobre otra`, () => {
        const columns = count === 4 ? 2 : count === 30 ? 6 : 12;
        const saved = Array.from({ length: count }, (_, i) => table(i + 1, ...placeOf(i, columns)));
        for (const screen of SCREENS) {
          for (const editable of [false, true]) {
            const at = `${screen[0]} px${editable ? ', al editar' : ''}`;
            const { fixture, host, map, painted, framed } = mount(saved, screen, editable);
            const opened = viewOf(map);
            const area = host.querySelector('.floor-viewport')!.getBoundingClientRect();
            expect(area.width).toBe(screen[0]);
            expect(map.isMoving()).withContext(at).toBeFalse();
            expectView(painted(), opened, `pintado, ${at}`);
            const boxes = Array.from(host.querySelectorAll('.table-cell')).map((tile) => tile.getBoundingClientRect());
            const left = Math.min(...boxes.map((b) => b.left));
            const right = Math.max(...boxes.map((b) => b.right));
            const top = Math.min(...boxes.map((b) => b.top));
            const bottom = Math.max(...boxes.map((b) => b.bottom));
            // Con 168 mesas el alejamiento máximo puede no alcanzar: ahí abre donde llega «Encuadrar».
            if (count < 168) {
              expect(left).withContext(at).toBeGreaterThanOrEqual(area.left);
              expect(top).withContext(at).toBeGreaterThanOrEqual(area.top);
              expect(right).withContext(at).toBeLessThanOrEqual(area.right);
              expect(bottom).withContext(at).toBeLessThanOrEqual(area.bottom);
              expect(left - area.left).withContext(at).toBeCloseTo(area.right - right, 0);
              // Arriba se deja el lugar del buscador y los controles.
              expect(top - area.top - 72).withContext(at).toBeCloseTo(area.bottom - bottom - 20, 0);
            }
            const overlaps = boxes.some((a, i) =>
              boxes.slice(i + 1).some((b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom),
            );
            expect(overlaps).withContext(at).toBeFalse();
            expectView(opened, framed(), at);
            // Lo guardado no cambia por dibujarlo más grande.
            for (const { table: row, x, y } of map.cells()) {
              if (row.pos_x !== null) expect([x, y]).toEqual([row.pos_x!, row.pos_y!]);
            }
            fixture.destroy();
          }
        }
      });
    }
  }

  it('168 mesas en un salón ancho se ven todas en tableta y computador', () => {
    for (const screen of SCREENS.slice(1)) {
      const { fixture, host } = mount(grid(168, 14), screen);
      const area = host.querySelector('.floor-viewport')!.getBoundingClientRect();
      const inside = Array.from(host.querySelectorAll('.table-cell')).every((tile) => {
        const b = tile.getBoundingClientRect();
        return b.left >= area.left && b.right <= area.right && b.top >= area.top && b.bottom <= area.bottom;
      });
      expect(inside).withContext(`${screen[0]} px`).toBeTrue();
      fixture.destroy();
    }
  });

  it('si las mesas llegan después, o llegan más, siguen todas a la vista sin animación', () => {
    const { fixture, map, show, framed } = mount([], [820, 600]);
    for (const count of [4, 30, 1]) {
      show(grid(count));
      expect(map.isMoving()).toBeFalse();
      expectView(viewOf(map), framed(), `${count} mesas`);
    }
    // «Mis mesas» sin ninguna, y luego se abre una.
    show([]);
    map.refit();
    show(grid(4));
    expectView(viewOf(map), framed(), 'tras quedar vacío');
    fixture.destroy();
  });

  it('al cambiar el tamaño se vuelve a encuadrar solo si nadie ha movido el mapa', async () => {
    const { fixture, host, map, framed } = mount(grid(30), [1440, 628]);
    await resized();
    for (const [width, height] of [[390, 572], [1920, 808], [820, 908]]) {
      host.style.width = `${width}px`;
      host.style.setProperty('--floor-map-height', `${height}px`);
      await resized();
      expectView(viewOf(map), framed(), `${width} px`);
    }
    map.zoomIn();
    const chosen = viewOf(map);
    host.style.width = '1000px';
    await resized();
    expect(viewOf(map)).toEqual(chosen);
    fixture.destroy();
  });

  it('oculto en otra pestaña no se encuadra; al mostrarse, sí', async () => {
    const { fixture, host, map, framed, show } = mount([], [820, 600]);
    host.style.display = 'none';
    show(grid(30));
    // Más que los reintentos por cuadro.
    await new Promise((done) => setTimeout(done, 250));
    host.style.display = 'block';
    await resized();
    expectView(viewOf(map), framed());
    fixture.destroy();
  });

  it('al volver a una pestaña encuadra de una vez, sin mostrar la vista anterior', () => {
    const { fixture, map, painted, framed } = mount(grid(30), [820, 600]);
    map.zoomIn();
    map.refit();
    fixture.detectChanges();
    expect(map.isMoving()).toBeFalse();
    expectView(painted(), framed());
    fixture.destroy();
  });

  it('con el mapa movido o acercado, los avisos en vivo no lo cambian', () => {
    const { fixture, host, map, show } = mount(grid(30), [820, 600]);
    const area = host.querySelector('.floor-viewport') as HTMLElement;
    const drag = () => {
      const fire = (type: string, x: number) =>
        area.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerId: 1, clientX: x, clientY: 300 }));
      spyOn(Element.prototype, 'setPointerCapture');
      fire('pointerdown', 300);
      fire('pointermove', 340);
      fire('pointercancel', 340);
    };
    const wheel = () => area.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, clientX: 400, clientY: 300, cancelable: true }));
    for (const move of [drag, wheel]) {
      map.refit();
      const whole = viewOf(map);
      move();
      const chosen = viewOf(map);
      expect(chosen).not.toEqual(whole);
      show(grid(30).map((t) => ({ ...t, status: 'occupied' as const })));
      expect(viewOf(map)).toEqual(chosen);
      // Tampoco si aparece una mesa nueva.
      show(grid(31));
      expect(viewOf(map)).toEqual(chosen);
      show(grid(30));
    }
    fixture.destroy();
  });

  it('al editar, acomodar una mesa no mueve el mapa; cancelar «Alinear» deja todas a la vista', () => {
    const { fixture, host, map, show } = mount(grid(4, 2), [820, 600], true);
    spyOn(Element.prototype, 'setPointerCapture');
    const whole = viewOf(map);
    show([table(1, 0, 0), table(2, 180, 20), table(3, 90, 200)]);
    const uneven = viewOf(map);
    expect(uneven).not.toEqual(whole);
    map.previewAlign();
    fixture.detectChanges();
    map.cancelAlign();
    fixture.detectChanges();
    expectView(viewOf(map), uneven);

    const tile = host.querySelectorAll('.table-cell')[2];
    const fire = (type: string, y: number) =>
      tile.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, pointerId: 1, clientX: 0, clientY: y }));
    fire('pointerdown', 0);
    fire('pointermove', 400);
    fire('pointerup', 400);
    const { x, y } = map.cells()[2];
    expect(y).toBeGreaterThan(200);
    // La página devuelve la mesa ya guardada en su lugar nuevo.
    show([table(1, 0, 0), table(2, 180, 20), table(3, x, y)]);
    expect(viewOf(map)).toEqual(uneven);
    fixture.destroy();
  });

  describe('barra del buscador, gemela del control de acercamiento', () => {
    const root = document.documentElement;
    let scale: string | null;
    let fixture: ComponentFixture<TableFloorMapComponent>;

    beforeEach(() => { scale = root.getAttribute('data-ui-scale'); });
    afterEach(() => {
      fixture.destroy();
      if (scale === null) root.removeAttribute('data-ui-scale');
      else root.setAttribute('data-ui-scale', scale);
    });

    /** Dos cuadros: el control se mide después de dibujarse. */
    const drawn = () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));
    const open = async (width: number, level: string) => {
      root.setAttribute('data-ui-scale', level);
      fixture = TestBed.createComponent(TableFloorMapComponent);
      const host = fixture.nativeElement as HTMLElement;
      host.style.cssText =
        `display:block;position:fixed;top:0;left:0;z-index:2147483647;width:${width}px;max-width:none;--floor-map-height:500px`;
      fixture.componentRef.setInput('tables', [table(1, 0, 0), table(2, 200, 0)]);
      fixture.detectChanges();
      const find = (selector: string) => host.querySelector(selector) as HTMLElement;
      // Los botones del control llegan a su tamaño con una transición de 200 ms.
      await drawn();
      await Promise.allSettled(find('.canvas-controls').getAnimations({ subtree: true }).map((a) => a.finished));
      await drawn();
      const bar = find('app-table-floor-search');
      const field = find('app-table-floor-search input') as HTMLInputElement;
      return {
        bar,
        field,
        controls: find('.canvas-controls'),
        area: find('.floor-canvas-wrapper').getBoundingClientRect(),
        send: (type: string) => {
          field.dispatchEvent(new Event(type));
          fixture.detectChanges();
        },
      };
    };
    const looks = (el: HTMLElement) => {
      const { borderRadius, boxShadow, backgroundColor } = getComputedStyle(el);
      return { borderRadius, boxShadow, backgroundColor };
    };

    for (const level of ['compact', 'large']) {
      for (const width of [540, 768, 1280, 1920]) {
        it(`${width} px, interfaz ${level}: cerrada es igual al control y abierta no lo tapa`, async () => {
          const { bar, field, controls, area, send } = await open(width, level);
          const control = controls.getBoundingClientRect();
          const closed = bar.getBoundingClientRect();
          expect(Math.abs(closed.width - control.width)).toBeLessThanOrEqual(1);
          expect(Math.abs(closed.height - control.height)).toBeLessThanOrEqual(1);
          expect(closed.top).toBeCloseTo(control.top, 1);
          expect(closed.left - area.left).toBeCloseTo(area.right - control.right, 1);
          expect(looks(bar)).toEqual(looks(controls));
          expect(field.placeholder).toBe('Buscar mesa');

          send('focus');
          const opened = bar.getBoundingClientRect();
          expect(opened.width).toBeGreaterThan(closed.width);
          expect(opened.width).toBeLessThanOrEqual(320);
          expect(opened.height).toBeCloseTo(closed.height, 1);
          expect(opened.right).toBeLessThan(control.left);
          expect(controls.getBoundingClientRect()).toEqual(control);
          send('blur');
          expect(bar.getBoundingClientRect()).toEqual(closed);

          send('focus');
          field.value = '1';
          send('input');
          send('blur');
          expect(bar.getBoundingClientRect().width).toBeCloseTo(opened.width, 1);
          // El campo sobresale de la barra, pero no tapa la primera mesa de la lista.
          const row = bar.querySelector('.row') as HTMLElement;
          const { left, top, width: rowWidth } = row.getBoundingClientRect();
          expect(row.contains(document.elementFromPoint(left + rowWidth / 2, top + 1))).toBeTrue();
        });
      }
    }

    it('en celular la lupa tiene el alto del control, se toca en 44 px y abierta ocupa el ancho', async () => {
      const { bar, field, controls, area, send } = await open(360, 'compact');
      const control = controls.getBoundingClientRect();
      const closed = bar.getBoundingClientRect();
      expect(Math.abs(closed.height - control.height)).toBeLessThanOrEqual(1);
      expect(closed.width).toBeCloseTo(closed.height, 1);
      expect(closed.top).toBeCloseTo(control.top, 1);
      const [x, y] = [closed.left + closed.width / 2, closed.top + closed.height / 2];
      for (const [dx, dy] of [[-21, 0], [21, 0], [0, -21], [0, 21]]) {
        expect(document.elementFromPoint(x + dx, y + dy)).withContext(`${dx}, ${dy}`).toBe(field);
      }
      send('focus');
      const opened = bar.getBoundingClientRect();
      expect(opened.width).toBeCloseTo(area.width - 20, 1);
      expect(opened.height).toBeCloseTo(closed.height, 1);
      expect(parseFloat(getComputedStyle(field).fontSize)).toBeGreaterThanOrEqual(16);
      expect(getComputedStyle(controls).visibility).toBe('hidden');
    });
  });

  it('al 100 % cada mesa mide entre 20 y 40 % más que antes', () => {
    for (const growth of [FLOOR_CARD.width / 216, FLOOR_CARD.height / 172]) {
      expect(growth).toBeGreaterThanOrEqual(1.2);
      expect(growth).toBeLessThanOrEqual(1.4);
    }
  });
});

@Component({
  imports: [TableFloorMapComponent, PullToRefreshDirective],
  template: `
    <main appPullToRefresh (pullRefresh)="refreshed()">
      <h1>Mesas</h1>
      <app-table-floor-map [tables]="tables()" [editable]="editable()" />
    </main>
  `,
})
class FloorPageComponent {
  readonly tables = signal<Table[]>([table(1, 0, 0), table(2, 200, 0)]);
  readonly editable = signal(false);
  readonly refreshed = jasmine.createSpy('pullRefresh');
}

describe('TableFloorMapComponent en el celular', () => {
  let fixture: ComponentFixture<FloorPageComponent>;
  const root = document.documentElement;
  let volume: string | null;

  beforeEach(async () => {
    volume = root.getAttribute('data-ui-volume');
    root.removeAttribute('data-ui-volume');
    await TestBed.configureTestingModule({
      imports: [FloorPageComponent],
      providers: [
        provideZonelessChangeDetection(),
        ...DATA_PROVIDERS,
        { provide: AdminTablesSseService, useValue: { paidSessionIds: signal(new Set()) } },
        { provide: TablesService, useValue: jasmine.createSpyObj('TablesService', ['releaseTable']) },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error']) },
        { provide: AuthFacade, useValue: { userPermissions: signal<string[]>([]) } },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(FloorPageComponent);
    fixture.detectChanges();
  });

  afterEach(() => {
    fixture.destroy();
    if (volume !== null) root.setAttribute('data-ui-volume', volume);
  });

  const find = (selector: string) => fixture.nativeElement.querySelector(selector) as HTMLElement;
  const map = () => fixture.debugElement.children[0].children[1].componentInstance as TableFloorMapComponent;
  const pullDown = (target: HTMLElement) => {
    const touch = (type: string, clientY: number, fingers = 1) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'touches', { value: Array(fingers).fill({ clientX: 100, clientY }) });
      target.dispatchEvent(event);
    };
    touch('touchstart', 100);
    touch('touchmove', 300);
    touch('touchend', 300, 0);
  };

  /** Fondos que alguna hoja le pone al estado, con el dedo, el ratón encima o el foco. */
  const statusBackgrounds = () => {
    const status = find('.table-cell .status');
    const found: string[] = [];
    const visit = (rules: CSSRuleList) => {
      for (const rule of Array.from(rules)) {
        if (rule instanceof CSSStyleRule) {
          const { backgroundColor, backgroundImage, background } = rule.style;
          if (!/\.status\b/.test(rule.selectorText) || !(background || backgroundColor || backgroundImage)) continue;
          const always = rule.selectorText.replace(/:(hover|focus-within|focus-visible|focus)\b/g, ':not(#none)');
          if (status.matches(always)) found.push(rule.selectorText);
        } else if ('cssRules' in rule) {
          visit(rule.cssRules as CSSRuleList);
        }
      }
    };
    for (const sheet of Array.from(document.styleSheets)) visit(sheet.cssRules);
    return found;
  };

  for (const editable of [false, true]) {
    const where = editable ? 'en «Gestionar mesas»' : 'en el plano';

    it(`${where} nada tapa el estado: ni en pantalla táctil, ni con el ratón, ni con el foco`, () => {
      fixture.componentInstance.editable.set(editable);
      fixture.detectChanges();
      expect(statusBackgrounds()).toEqual([]);
    });

    it(`${where} arrastrar hacia abajo no recarga, tampoco con acercamiento`, () => {
      fixture.componentInstance.editable.set(editable);
      for (const zoom of [0.6, 0.9, 1.6]) {
        map().zoom.set(zoom);
        fixture.detectChanges();
        for (const zone of ['.floor-viewport', '.table-cell', '.table-cell .status']) pullDown(find(zone));
      }
      expect(fixture.componentInstance.refreshed).not.toHaveBeenCalled();
    });
  }

  it('fuera del plano, jalar hacia abajo sigue refrescando', () => {
    pullDown(find('h1'));
    expect(fixture.componentInstance.refreshed).toHaveBeenCalledTimes(1);
  });
});
