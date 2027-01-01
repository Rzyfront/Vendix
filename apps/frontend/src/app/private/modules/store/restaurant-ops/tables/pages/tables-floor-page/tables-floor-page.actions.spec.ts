import { OverlayContainer } from '@angular/cdk/overlay';
import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, DeferBlockBehavior, TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { of, tap } from 'rxjs';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { ScrollableTabsComponent } from '../../../../../../../shared/components/scrollable-tabs/scrollable-tabs.component';
import { StickyHeaderComponent } from '../../../../../../../shared/components/sticky-header/sticky-header.component';
import { DialogService, ToastService } from '../../../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { STORE_TIMEZONE } from '../../../../../../../shared/services/store-timezone.token';
import { PanelHistoryService } from '../../../../../../../shared/services/panel-history.service';
import { LodgingReservationsService } from '../../../../hospitality/reservations/services/lodging-reservations.service';
import { StoreOrdersService } from '../../../../orders/services/store-orders.service';
import { PosTicketService } from '../../../../pos/services/pos-ticket.service';
import { SaleTicketAutoPrintService } from '../../../../pos/services/sale-ticket-auto-print.service';
import { KitchenTicketsService } from '../../../kds/services';
import { KdsSseService } from '../../../kds/services/kds-sse.service';
import { KitchenTicketPrintService } from '../../../kds/services/kitchen-ticket-print.service';
import { OpenTableModalComponent } from '../../components/open-table-modal/open-table-modal.component';
import { TableAccountWindowsComponent } from '../../components/table-account-windows/table-account-windows.component';
import { TableActionsMenuComponent } from '../../components/table-actions-menu/table-actions-menu.component';
import { TableFloorMapComponent } from '../../components/table-floor-map/table-floor-map.component';
import { TableQuickActionsComponent } from '../../components/table-quick-actions/table-quick-actions.component';
import { Table } from '../../interfaces';
import { AdminTablesSseService } from '../../services/admin-tables-sse.service';
import { LoyaltyCounterService } from '../../../../loyalty-counter/loyalty-counter.service';
import { TablesService } from '../../services/tables.service';
import { TablesFloorPageComponent } from './tables-floor-page.component';

const mesa = (id: number, status: Table['status']): Table =>
  ({
    id, store_id: 1, name: `Mesa ${id}`, zone: null, capacity: 4, status, effective_status: status,
    pos_x: null, pos_y: null, created_at: '', updated_at: '',
    active_session:
      status === 'occupied'
        ? { id: id * 10, order_id: id * 100, opened_by: 7, waiter: null, opened_at: '', closed_at: null, guest_count: 2 }
        : null,
  }) as Table;

/** QUI-1389 — del «⋯» del plano real a su menú, con el plano quieto. */
describe('TablesFloorPageComponent · «⋯» en el plano', () => {
  let fixture: ComponentFixture<TablesFloorPageComponent>;
  let release: jasmine.Spy;
  const el = (): HTMLElement => fixture.nativeElement;
  const dots = (id: number) => el().querySelector<HTMLElement>(`.cell-actions[aria-label="Opciones de Mesa ${id}"]`)!;
  const menu = () => document.querySelector<HTMLElement>('[data-testid="table-actions-menu"]');
  const labels = () =>
    Array.from(menu()?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []).map((b) => b.dataset['action']);
  const settle = async () => {
    for (let i = 0; i < 4; i++) {
      await new Promise((resolve) => setTimeout(resolve));
      await fixture.whenStable();
    }
  };

  beforeEach(async () => {
    localStorage.clear();
    const floorTables = signal<Table[]>([]);
    let floor = [mesa(1, 'available'), mesa(2, 'occupied'), mesa(3, 'cleaning')];
    release = jasmine.createSpy('releaseTable').and.callFake(() => {
      floor = [floor[0], floor[1], mesa(3, 'available')];
      return of(floor[2]);
    });
    await TestBed.configureTestingModule({
      imports: [TablesFloorPageComponent],
      deferBlockBehavior: DeferBlockBehavior.Playthrough,
      providers: [
        provideZonelessChangeDetection(),
        { provide: LoyaltyCounterService, useValue: { open: () => false } },
        provideRouter([]),
        {
          provide: AuthFacade,
          useValue: {
            user: signal({ id: 7 }), userPermissions: signal<string[]>([]), userRoles: signal(['super_admin']),
            isHospitality: () => false,
          },
        },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['success', 'error', 'warning']) },
        { provide: DialogService, useValue: {} },
        { provide: STORE_TIMEZONE, useValue: () => 'America/Bogota' },
        { provide: CurrencyFormatService, useValue: { format: (v: number) => `$${v}` } },
        {
          provide: TablesService,
          useValue: {
            floorTables,
            isReadingFloor: () => false,
            getFloorMap: () => of(null).pipe(tap(() => floorTables.set(floor))),
            getSession: () =>
              of({ id: 20, table_id: 2, order_id: 200, closed_at: null, order: { id: 200, order_items: [] } }),
            getFinancialSplit: () => of(null),
            releaseTable: release,
          },
        },
        {
          provide: AdminTablesSseService,
          useValue: {
            tablesLive: signal(new Map()), connectionState: signal('connected'), mode: signal('sse'),
            waiterCall: signal(null), lastEvent: signal(null), paidSessionIds: signal(new Set()),
            snapshotCount: signal(0), connect: () => undefined, disconnect: () => undefined,
            currentSeq: () => 0, accountChangeSeq: () => 0,
          },
        },
        {
          provide: KdsSseService,
          useValue: { lastEvent: signal(null), tickets: signal([]), connect: () => undefined, disconnect: () => undefined },
        },
        { provide: KitchenTicketPrintService, useValue: { isPhysicalKitchen: signal(false) } },
        { provide: KitchenTicketsService, useValue: {} },
        { provide: SaleTicketAutoPrintService, useValue: { afterCharge: () => Promise.resolve() } },
        { provide: PosTicketService, useValue: {} },
        { provide: StoreOrdersService, useValue: {} },
        { provide: LodgingReservationsService, useValue: {} },
        { provide: PanelHistoryService, useValue: {} },
        { provide: StoreSettingsFacade, useValue: { settings: signal(null), pos: signal({ allow_anonymous_sales: true }) } },
      ],
    })
      .overrideComponent(TablesFloorPageComponent, {
        set: {
          imports: [ScrollableTabsComponent, StickyHeaderComponent, TableFloorMapComponent, TableActionsMenuComponent, TableQuickActionsComponent],
          schemas: [NO_ERRORS_SCHEMA],
        },
      })
      .overrideComponent(TableQuickActionsComponent, {
        remove: { imports: [TableAccountWindowsComponent] },
        add: { schemas: [NO_ERRORS_SCHEMA] },
      })
      .compileComponents();
    fixture = TestBed.createComponent(TablesFloorPageComponent);
    await settle();
  });

  afterEach(() => {
    fixture.destroy();
    TestBed.inject(OverlayContainer).ngOnDestroy();
  });

  it('mesa ocupada: abre el menú de la cuenta sin entrar a ella y marca su botón', async () => {
    const navigate = spyOn(TestBed.inject(Router), 'navigate');
    dots(2).click();
    await settle();
    expect(labels()).toContain('close');
    expect(dots(2).getAttribute('aria-expanded')).toBe('true');
    expect(navigate).not.toHaveBeenCalled();

    document.querySelector<HTMLElement>('.cdk-overlay-backdrop')!.click();
    await settle();
    expect(menu()).toBeNull();
    expect(dots(2).getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(dots(2));
  });

  it('«Ver orden» guarda dónde estaba el plano para el regreso', async () => {
    spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
    const map = fixture.debugElement.query((node) => node.name === 'app-table-floor-map')
      .componentInstance as TableFloorMapComponent;
    map.zoom.set(1.7);
    map.panX.set(-33);
    dots(2).click();
    await settle();
    menu()!.querySelector<HTMLElement>('[data-action="view-order"]')!.click();
    await settle();
    expect(TestBed.inject(TablesService).floorViewToRestore).toEqual(jasmine.objectContaining({ zoom: 1.7, panX: -33 }));
  });

  it('«Dejar libre» actualiza la mesa sin desmontar ni mover el plano', async () => {
    const map = fixture.debugElement.query((node) => node.name === 'app-table-floor-map')
      .componentInstance as TableFloorMapComponent;
    map.zoom.set(1.7);
    map.panX.set(-33);
    dots(3).click();
    await settle();
    expect(labels()).toEqual(['release']);
    menu()!.querySelector<HTMLElement>('[data-action="release"]')!.click();
    await settle();
    expect(release).toHaveBeenCalledOnceWith(3, null);
    expect(menu()).toBeNull();
    expect(map.cells().find((cell) => cell.table.id === 3)!.displayStatus).toBe('available');
    expect([map.zoom(), map.panX()]).toEqual([1.7, -33]);
    expect(el().querySelector('app-table-floor-map')!.isConnected).toBeTrue();
  });

  /** T144 — una mesa libre no tiene menú: tocarla abre de una vez la ventana. */
  describe('mesa libre', () => {
    const page = () => fixture.componentInstance;
    const map = () =>
      fixture.debugElement.query((node) => node.name === 'app-table-floor-map').componentInstance as TableFloorMapComponent;
    const cell = (id: number) => el().querySelector<HTMLElement>(`.table-cell[data-table-id="${id}"]`)!;
    const modal = () => el().querySelector('app-open-table-modal') as unknown as { isOpen: boolean; table: Table | null };
    const put = async (...tables: Table[]) => {
      (TestBed.inject(TablesService).floorTables as unknown as { set(value: Table[]): void }).set(tables);
      await settle();
    };
    const qrOnly = (id: number): Table => ({ ...mesa(id, 'occupied'), active_session: null });
    const pointer = (target: Element, type: string, x: number, y: number, pointerId = 1) =>
      target.dispatchEvent(
        new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerId, clientX: x, clientY: y }),
      );

    beforeEach(() => {
      // El puntero simulado no se puede capturar.
      spyOn(Element.prototype, 'setPointerCapture');
      spyOn(Element.prototype, 'releasePointerCapture');
      Object.assign(el().style, { position: 'fixed', top: '0', left: '0', zIndex: '99999' });
      el().style.setProperty('--floor-map-height', '400px');
      fixture.componentRef.setInput('embedded', true);
    });

    for (const [where, width, zoom] of [['celular', 390, 0.3], ['tableta', 700, 0.6], ['escritorio', 1000, 1]] as const) {
      it(`${where}: cualquier punto de la mesa abre la ventana, nunca el menú`, async () => {
        el().style.width = `${width}px`;
        await put(mesa(1, 'available'), qrOnly(4), mesa(2, 'occupied'));
        map().zoom.set(zoom);
        await settle();
        const size = cell(1).offsetWidth;
        expect(size).toBe(cell(2).offsetWidth);
        for (const id of [1, 4]) {
          expect(dots(id)).withContext(`«⋯» ${id}`).toBeNull();
          map().panX.set(20 - cell(id).offsetLeft * zoom);
          map().panY.set(70 - cell(id).offsetTop * zoom);
          await settle();
          const box = cell(id).getBoundingClientRect();
          for (const fx of [0.08, 0.5, 0.92]) {
            for (const fy of [0.1, 0.5, 0.92]) {
              const at = `mesa ${id} ${fx},${fy}`;
              const [x, y] = [box.left + box.width * fx, box.top + box.height * fy];
              const target = document.elementFromPoint(x, y);
              expect(cell(id).contains(target)).withContext(at).toBeTrue();
              if (!target) continue;
              pointer(target, 'pointerdown', x, y);
              pointer(target, 'pointerup', x, y);
              (target as HTMLElement).click?.();
              await settle();
              expect(modal().isOpen).withContext(at).toBeTrue();
              expect(modal().table?.id).withContext(at).toBe(id);
              expect(menu()).withContext(at).toBeNull();
              page().onCloseModal();
              await settle();
            }
          }
        }
      });
    }

    /** Toque de dedo: el clic llega al final y cae en lo que haya en ese punto. */
    const touch = async (x: number, y: number, afterUp: () => Promise<void> = settle) => {
      const target = document.elementFromPoint(x, y)!;
      const init = { bubbles: true, cancelable: true, button: 0, pointerId: 1, pointerType: 'touch', clientX: x, clientY: y };
      target.dispatchEvent(new PointerEvent('pointerdown', init));
      target.dispatchEvent(new PointerEvent('pointerup', init));
      await afterUp();
      if (target.dispatchEvent(new TouchEvent('touchend', { bubbles: true, cancelable: true }))) {
        (document.elementFromPoint(x, y) as HTMLElement).click();
      }
      await settle();
    };

    for (const label of ['Consumidor final', 'Alias', 'Cancelar']) {
      it(`con el dedo, el toque que abre la ventana no presiona «${label}»`, async () => {
        const window_ = TestBed.createComponent(OpenTableModalComponent);
        document.body.append(el()); // TestBed saca de la página al componente anterior.
        const opened = jasmine.createSpy('open');
        const closed = jasmine.createSpy('isOpenChange');
        window_.componentInstance.open.subscribe(opened);
        window_.componentInstance.isOpenChange.subscribe(closed);
        try {
          el().style.width = '390px';
          await settle();
          const at = cell(1).getBoundingClientRect();
          const [x, y] = [at.left + at.width / 2, at.top + at.height / 2];
          expect(cell(1).contains(document.elementFromPoint(x, y))).toBeTrue();
          await touch(x, y, async () => {
            await settle();
            expect(modal().isOpen).toBeTrue();
            // La ventana se dibuja con esa opción justo debajo del dedo.
            const host: HTMLElement = window_.nativeElement;
            Object.assign(host.style, { position: 'fixed', inset: '0', zIndex: '100000', transform: 'translate(0, 0)' });
            window_.componentRef.setInput('table', mesa(1, 'available'));
            window_.componentRef.setInput('isOpen', true);
            await settle();
            host.getAnimations({ subtree: true }).forEach((animation) => animation.finish());
            const option = Array.from(host.querySelectorAll('button')).find((b) => b.textContent!.includes(label))!;
            option.scrollIntoView({ block: 'center', behavior: 'instant' });
            const box = option.getBoundingClientRect();
            host.style.transform = `translate(${x - box.left - box.width / 2}px, ${y - box.top - box.height / 2}px)`;
            expect(option.contains(document.elementFromPoint(x, y))).toBeTrue();
          });
          expect(opened).not.toHaveBeenCalled();
          expect(closed).not.toHaveBeenCalled();
          expect(window_.componentInstance.mode()).toBeNull();
          expect(modal().isOpen).toBeTrue();
        } finally {
          window_.destroy();
        }
      });
    }

    it('con el dedo, «⋯» sigue recibiendo su clic, también después de abrir una mesa', async () => {
      const center = (target: Element) => {
        const box = target.getBoundingClientRect();
        return [box.left + box.width / 2, box.top + box.height / 2] as const;
      };
      // Un lápiz sin `touchend` no deja pendiente el clic siguiente.
      const init = { bubbles: true, cancelable: true, button: 0, pointerId: 1, pointerType: 'pen' };
      cell(1).dispatchEvent(new PointerEvent('pointerdown', init));
      cell(1).dispatchEvent(new PointerEvent('pointerup', init));
      await settle();
      expect(modal().isOpen).toBeTrue();
      page().onCloseModal();
      await settle();
      await touch(...center(dots(3)));
      expect(labels()).toEqual(['release']);
    });

    it('arrastrar o pellizcar desde la mesa no abre nada; Enter sí', async () => {
      pointer(cell(1), 'pointerdown', 50, 50);
      pointer(cell(1), 'pointermove', 120, 90);
      pointer(cell(1), 'pointerup', 120, 90);
      await settle();
      expect(modal().isOpen).toBeFalse();

      pointer(cell(1), 'pointerdown', 50, 50, 1);
      pointer(cell(1), 'pointerdown', 90, 50, 2);
      pointer(cell(1), 'pointermove', 140, 50, 2);
      pointer(cell(1), 'pointerup', 140, 50, 2);
      pointer(cell(1), 'pointerup', 50, 50, 1);
      await settle();
      expect(modal().isOpen).toBeFalse();

      expect(cell(1).getAttribute('role')).toBe('button');
      expect(cell(1).getAttribute('aria-label')).toContain('Mesa 1');
      cell(1).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      await settle();
      expect(modal().isOpen).toBeTrue();
      expect(modal().table?.id).toBe(1);
    });

    it('en vivo: al ocuparse aparece su «⋯»; al quedar libre desaparece y el foco pasa a la mesa', async () => {
      expect(dots(1)).toBeNull();
      await put(mesa(1, 'occupied'), mesa(2, 'occupied'));
      expect(dots(1)).not.toBeNull();
      dots(1).focus();
      await put(mesa(1, 'available'), mesa(2, 'occupied'));
      expect(dots(1)).toBeNull();
      expect(document.activeElement).toBe(cell(1));
    });

    it('si queda libre con su menú abierto, el menú se cierra y avisa', async () => {
      dots(3).click();
      await settle();
      expect(labels()).toEqual(['release']);
      await put(mesa(1, 'available'), mesa(3, 'available'));
      expect(menu()).toBeNull();
      expect(TestBed.inject(ToastService).warning).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(cell(3));
    });
  });

  /** T137 — en Mesas y en «Mi restaurante» el plano abre como lo deja «Encuadrar». */
  for (const embedded of [false, true]) {
    it(`${embedded ? 'en «Mi restaurante»' : 'en Mesas'} abre con todas las mesas a la vista, también al cambiar de pestaña`, async () => {
      const map = () =>
        fixture.debugElement.query((node) => node.name === 'app-table-floor-map').componentInstance as TableFloorMapComponent;
      const view = () => [map().zoom(), map().panX(), map().panY()];
      el().style.width = '390px';
      el().style.setProperty('--floor-map-height', '400px');
      fixture.componentRef.setInput('embedded', embedded);
      await settle();
      const page = fixture.componentInstance;
      const check = (at: string) => {
        const opened = view();
        expect(map().isMoving()).withContext(at).toBeFalse();
        map().zoom.set(2);
        map().resetView();
        view().forEach((value, i) => expect(opened[i]).withContext(at).toBeCloseTo(value, 1));
        // La persona lo deja en otra parte antes de cambiar de pestaña.
        map().zoomIn();
      };
      page.loadFloor();
      await settle();
      check('al entrar');
      for (const id of ['mine', 'all', 'occupied', 'all', 'deliveries', 'mine']) {
        page.onTabChanged(id);
        await settle();
        if (id === 'all' || id === 'mine') check(id);
      }
      // Oculto en la otra mitad de «Mi restaurante» y de vuelta.
      el().style.display = 'none';
      await settle();
      el().style.display = '';
      page.refitFloor();
      await settle();
      check('de vuelta de Órdenes');
    });
  }

  /** QUI-1391 — las flechas tras elegir una pestaña de la cabecera real. */
  describe('flechas tras elegir una pestaña', () => {
    const map = () =>
      fixture.debugElement.query((node) => node.name === 'app-table-floor-map').componentInstance as TableFloorMapComponent;
    const view = () => [map().zoom(), map().panX(), map().panY()];
    const tab = (id: string) => el().querySelector<HTMLElement>(`[role="tab"][data-tab-id="${id}"]`)!;
    const choose = async (id: string, detail: number) => {
      tab(id).focus();
      tab(id).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail }));
      await settle();
    };
    /** La tecla llega a donde está el foco, como en el navegador. */
    const key = async (name: string) => {
      const ev = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true });
      (document.activeElement ?? document.body).dispatchEvent(ev);
      await settle();
      return ev;
    };

    beforeEach(() => {
      Object.assign(el().style, { position: 'fixed', top: '0', left: '0', width: '700px', zIndex: '99999' });
      el().style.setProperty('--floor-map-height', '240px');
    });

    it('con el mouse, en «Mis mesas» y de vuelta en «Todas», mueven el mapa', async () => {
      for (const id of ['mine', 'occupied', 'all']) {
        await choose(id, 1);
        if (id === 'occupied') continue;
        for (const name of ['ArrowUp', 'ArrowRight']) {
          map().resetView();
          await new Promise((resolve) => setTimeout(resolve, 400));
          const before = view();
          expect((await key(name)).defaultPrevented).withContext(`${id} ${name}`).toBeTrue();
          expect(view()).withContext(`${id} ${name}`).not.toEqual(before);
          expect(fixture.componentInstance.view()).toBe(id as 'mine' | 'all');
        }
      }
    });

    it('en el Panel principal, con las pestañas sin caber, ← y → también mueven el mapa', async () => {
      el().style.width = '260px';
      fixture.componentRef.setInput('embedded', true);
      await settle();
      const barTab = (id: string) => el().querySelector<HTMLElement>(`app-scrollable-tabs [data-tab-id="${id}"]`)!;
      const bar = barTab('mine').closest('nav')!;
      Object.assign(bar.style, { overflowX: 'auto' });
      expect(bar.scrollWidth).toBeGreaterThan(bar.clientWidth);
      for (const id of ['mine', 'all']) {
        barTab(id).focus();
        barTab(id).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
        await settle();
        expect(fixture.componentInstance.view()).toBe(id as 'mine' | 'all');
        map().resetView();
        await new Promise((resolve) => setTimeout(resolve, 400));
        const before = view();
        expect((await key('ArrowRight')).defaultPrevented).withContext(id).toBeTrue();
        expect(view()).withContext(id).not.toEqual(before);
      }
      // Con el teclado conserva el foco, para seguir recorriendo la barra.
      barTab('mine').focus();
      barTab('mine').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 }));
      await settle();
      expect(document.activeElement).toBe(barTab('mine'));
    });

    it('con el teclado, la pestaña conserva el foco y ← y → cambian de pestaña', async () => {
      await choose('mine', 0);
      expect(document.activeElement).toBe(tab('mine'));
      await key('ArrowLeft');
      expect(fixture.componentInstance.view()).toBe('all');
      expect(document.activeElement).toBe(tab('all'));
    });
  });
});
