import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Subject, of, throwError } from 'rxjs';
import type { Table } from '../../interfaces';
import { AdminTablesSseService } from '../../services/admin-tables-sse.service';
import { TablesService } from '../../services/tables.service';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import {
  TableFloorMapComponent,
  type TablesRepositionedEvent,
} from './table-floor-map.component';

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
    expect(tile.querySelector('.footer-meta')?.textContent?.trim()).toBe('Ana Rojas');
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
    expect(tile.querySelector('.footer-meta')?.textContent?.trim()).toBe('#42');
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
    expect(tile.querySelector('.meta.account')?.textContent?.trim()).toBe('Señora de rojo');
    expect(tile.getAttribute('aria-label')).toContain('Cuenta: Señora de rojo');
  });

  it('shows no account line for consumidor final or a free table', () => {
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

    expect(fixture.nativeElement.querySelectorAll('.meta.account').length).toBe(0);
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

  const pill = (index = 0): HTMLElement =>
    (fixture.nativeElement.querySelectorAll('.table-cell .status') as NodeListOf<HTMLElement>)[index];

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
  const drag = (index: number, dx: number, dy: number, release = true) => {
    const target = tile(index);
    target.dispatchEvent(pointer('pointerdown', 0, 0));
    target.dispatchEvent(pointer('pointermove', dx, dy));
    fixture.detectChanges();
    if (release) target.dispatchEvent(pointer('pointerup', dx, dy));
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
    expect(el().querySelector('.drop-spot')).not.toBeNull();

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
    expect(el().querySelector('.guide--horizontal')).not.toBeNull();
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
    drag(0, 2, 2);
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
    const pill = () => tile(0).querySelector<HTMLElement>('.status')!;
    const tapPill = () => {
      pill().dispatchEvent(pointer('pointerdown', 0, 0));
      pill().dispatchEvent(pointer('pointerup', 0, 0));
      pill().click();
      fixture.detectChanges();
    };
    render([{ ...table(1, 0, 0), status: 'cleaning' }, table(2, 180, 20)]);

    fixture.componentInstance.setScope('picked');
    fixture.detectChanges();
    expect(pill().getAttribute('role')).toBeNull();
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
