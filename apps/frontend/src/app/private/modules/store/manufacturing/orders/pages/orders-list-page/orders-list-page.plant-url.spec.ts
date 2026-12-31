import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { of, throwError } from 'rxjs';
import { OrdersListPageComponent } from './orders-list-page.component';
import { ManufacturingFormulasService, ManufacturingOrdersService } from '../../../services';
import { ProductionListOrder } from '../../../interfaces';
import { ProductionOrdersService } from '../../../../restaurant-ops/production/services/production-orders.service';
import { ProductionSessionService } from '../../../../restaurant-ops/production/services/production-session.service';
import { ProductionSseService } from '../../../../restaurant-ops/production/services/production-sse.service';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import { DialogService, ToastService } from '../../../../../../../shared/components/index';

type Session = { id: number; state: string; plant_id: number | null; plant: { id: number; name: string } | null };

const ALL_PERMISSIONS = [
  'store:production_orders:read',
  'store:production_orders:update',
  'store:manufacturing:orders:read',
  'store:manufacturing:orders:update',
];

/**
 * QUI-1532 — una sola lista de órdenes: con varias plantas primero se elige la
 * planta (como la estación del KDS), eso abre la sesión de producción en ella y
 * filtra la lista. La planta viaja en `?plant_id=` (QUI-1065).
 */
describe('OrdersListPageComponent: planta al entrar (QUI-1532)', () => {
  let component: OrdersListPageComponent;
  let orders: jasmine.SpyObj<ManufacturingOrdersService>;
  let kitchen: jasmine.SpyObj<ProductionOrdersService>;
  let dialog: jasmine.SpyObj<DialogService>;
  let toast: jasmine.SpyObj<ToastService>;
  let router: { url: string; navigate: jasmine.Spy; routerState: { snapshot: { root: { queryParams: Record<string, string> } } } };
  let permissions: string[];
  let industries: string[];
  const plants = signal<Array<{ id: number; name: string; code: string | null; is_default: boolean }>>([]);
  const current = signal<Session | null>(null);
  let session: Record<string, unknown> & { close: jasmine.Spy; start: jasmine.Spy; selectPlant: jasmine.Spy; refresh: jasmine.Spy };

  const active = (plantId: number | null): Session => ({
    id: 90,
    state: 'active',
    plant_id: plantId,
    plant: plantId ? { id: plantId, name: `Planta ${plantId}` } : null,
  });
  const lastQuery = () => orders.listAll.calls.mostRecent().args[0] ?? {};
  const sentParams = () => router.navigate.calls.mostRecent().args[1].queryParams;
  const clean = { search: null, status: null, product_id: null, origin: null, plant_id: null, due_start: null, due_end: null, page: null };
  const headerIds = () => component.headerActions().map((a) => a.id);

  const setup = (query: Record<string, string>, plantIds: number[], open: Session | null = null) => {
    router.routerState.snapshot.root.queryParams = query;
    plants.set(plantIds.map((id, i) => ({ id, name: `Planta ${id}`, code: `P${id}`, is_default: i === 0 })));
    current.set(open);
    component = TestBed.createComponent(OrdersListPageComponent).componentInstance;
    component.ngOnInit();
  };

  beforeEach(async () => {
    permissions = [...ALL_PERMISSIONS];
    industries = ['manufacturing'];
    orders = jasmine.createSpyObj('ManufacturingOrdersService', ['listAll']);
    orders.listAll.and.returnValue(of({ data: [], meta: { total: 0 } }) as never);
    kitchen = jasmine.createSpyObj('ProductionOrdersService', ['start', 'complete', 'cancel']);
    dialog = jasmine.createSpyObj('DialogService', ['confirm', 'prompt']);
    dialog.confirm.and.resolveTo(true);
    toast = jasmine.createSpyObj('ToastService', ['error', 'success', 'warning']);
    router = {
      url: '/admin/manufacturing/orders',
      navigate: jasmine.createSpy('navigate').and.resolveTo(true),
      routerState: { snapshot: { root: { queryParams: {} } } },
    };
    session = {
      plants,
      session: current,
      canProduce: () => current()?.state === 'active',
      refresh: jasmine.createSpy('refresh').and.callFake(() => of(current())),
      selectPlant: jasmine.createSpy('selectPlant'),
      close: jasmine.createSpy('close').and.callFake(() => {
        current.set(null);
        return of({});
      }),
      start: jasmine.createSpy('start').and.returnValue(of({ id: 91 })),
    };

    await TestBed.configureTestingModule({
      imports: [OrdersListPageComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: ManufacturingOrdersService, useValue: orders },
        { provide: ManufacturingFormulasService, useValue: { listProducts: () => of([]) } },
        { provide: ProductionOrdersService, useValue: kitchen },
        { provide: ProductionSessionService, useValue: session },
        { provide: ProductionSseService, useValue: { listen: () => {} } },
        { provide: AuthFacade, useValue: { storeIndustries: () => industries, hasPermission: (p: string) => permissions.includes(p) } },
        { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota' } },
        { provide: ToastService, useValue: toast },
        { provide: DialogService, useValue: dialog },
        { provide: Router, useValue: router },
      ],
    })
      .overrideComponent(OrdersListPageComponent, { set: { template: '', imports: [] } })
      .compileComponents();
  });

  describe('entrada', () => {
    it('con varias plantas y sin sesión pide la planta y todavía no carga la lista', () => {
      setup({}, [7, 8]);

      expect(component.view()).toBe('choose');
      expect(orders.listAll).not.toHaveBeenCalled();
      expect(headerIds()).toEqual([]);
    });

    it('con una sola planta entra directo, sin filtro y sin «Cambiar de planta»', () => {
      setup({}, [7]);

      expect(component.view()).toBe('list');
      expect(orders.listAll).toHaveBeenCalledTimes(1);
      expect(lastQuery().plant_id).toBeUndefined();
      expect(headerIds()).not.toContain('change-plant');
      expect(router.navigate).not.toHaveBeenCalled();
    });

    it('con la sesión de hoy abierta entra a la planta de esa sesión', () => {
      setup({}, [7, 8], active(8));

      expect(component.view()).toBe('list');
      expect(lastQuery().plant_id).toBe(8);
      expect(component.subtitle()).toBe('Planta: Planta 8');
      expect(sentParams()).toEqual({ ...clean, plant_id: '8' });
    });

    it('una sesión vencida no elige la planta por la persona', () => {
      setup({}, [7, 8], { ...active(8), state: 'expired' });
      expect(component.view()).toBe('choose');
    });

    it('al volver de una orden con ?plant_id= la lista sale ya filtrada', () => {
      setup({ plant_id: '7' }, [7, 8]);

      expect(orders.listAll).toHaveBeenCalledTimes(1);
      expect(lastQuery().plant_id).toBe(7);
      expect(router.navigate).not.toHaveBeenCalled();
    });

    it('una planta del enlace que no es de la tienda se ignora y se pide elegir', () => {
      setup({ plant_id: '99' }, [7, 8]);
      expect(component.view()).toBe('choose');
    });

    it('con una sola planta el enlace no deja la lista filtrada', () => {
      setup({ plant_id: '7' }, [7]);

      expect(lastQuery().plant_id).toBeUndefined();
      expect(sentParams()).toEqual(clean);
    });

    it('si no se pueden leer las plantas avisa y muestra la lista completa', () => {
      session.refresh.and.returnValue(throwError(() => 'Sin conexión'));
      setup({}, []);

      expect(toast.error).toHaveBeenCalledWith('Sin conexión');
      expect(component.view()).toBe('list');
      expect(orders.listAll).toHaveBeenCalledTimes(1);
    });
  });

  describe('elegir y cambiar de planta', () => {
    it('elegir abre la sesión de producción en esa planta y filtra la lista', async () => {
      setup({}, [7, 8]);
      await component.pickPlant(8);

      expect(session.selectPlant).toHaveBeenCalledWith(8);
      expect(session.start).toHaveBeenCalledOnceWith('plant');
      expect(session.close).not.toHaveBeenCalled();
      expect(component.view()).toBe('list');
      expect(lastQuery().plant_id).toBe(8);
    });

    it('cambiar de planta confirma, cierra la sesión actual y abre la nueva', async () => {
      setup({}, [7, 8], active(7));
      component.onActionClick('change-plant');
      expect(component.view()).toBe('choose');
      await component.pickPlant(8);

      expect(dialog.confirm).toHaveBeenCalledTimes(1);
      expect(session.close).toHaveBeenCalledOnceWith(90);
      expect(session.close).toHaveBeenCalledBefore(session.start);
      expect(lastQuery().plant_id).toBe(8);
    });

    it('si no confirma, la sesión sigue abierta y se queda eligiendo', async () => {
      dialog.confirm.and.resolveTo(false);
      setup({}, [7, 8], active(7));
      component.changePlant();
      await component.pickPlant(8);

      expect(session.close).not.toHaveBeenCalled();
      expect(session.start).not.toHaveBeenCalled();
      expect(component.view()).toBe('choose');
    });

    it('si la sesión ya se cerró en otra pestaña no intenta cerrarla y abre la nueva', async () => {
      setup({}, [7, 8], active(7));
      component.changePlant();
      session.refresh.and.returnValue(of(null));
      await component.pickPlant(8);

      expect(dialog.confirm).not.toHaveBeenCalled();
      expect(session.close).not.toHaveBeenCalled();
      expect(session.start).toHaveBeenCalledOnceWith('plant');
      expect(lastQuery().plant_id).toBe(8);
    });

    it('volver a elegir la planta de la sesión no la cierra ni la reabre', async () => {
      setup({}, [7, 8], active(7));
      component.changePlant();
      await component.pickPlant(7);

      expect(session.close).not.toHaveBeenCalled();
      expect(session.start).not.toHaveBeenCalled();
      expect(component.view()).toBe('list');
    });

    it('«Ver todas las plantas» muestra todas sin tocar la sesión', async () => {
      setup({}, [7, 8]);
      await component.pickPlant('all');

      expect(session.start).not.toHaveBeenCalled();
      expect(lastQuery().plant_id).toBeUndefined();
      expect(sentParams()).toEqual({ ...clean, plant_id: 'all' });
      expect(component.subtitle()).toBe('Todas las plantas');
    });

    it('quien solo consulta elige la planta sin abrir sesión', async () => {
      permissions = ['store:manufacturing:orders:read'];
      setup({}, [7, 8]);
      await component.pickPlant(7);

      expect(session.start).not.toHaveBeenCalled();
      expect(lastQuery().plant_id).toBe(7);
    });

    it('si la sesión no abre muestra el motivo y sigue eligiendo', async () => {
      session.start.and.returnValue(throwError(() => 'La planta está inactiva'));
      setup({}, [7, 8]);
      await component.pickPlant(7);

      expect(toast.error).toHaveBeenCalledWith('La planta está inactiva');
      expect(component.view()).toBe('choose');
      expect(component.switching()).toBeFalse();
    });
  });

  describe('filtros', () => {
    it('quedan en el enlace y limpiarlos conserva la planta', () => {
      setup({ plant_id: '7' }, [7, 8]);

      component.onFilterChange({ status: 'draft', origin: 'stock' });
      expect(lastQuery()).toEqual(jasmine.objectContaining({ status: 'draft', origin: 'stock', plant_id: 7 }));
      expect(sentParams()).toEqual({ ...clean, status: 'draft', origin: 'stock', plant_id: '7' });

      component.clearFilters();
      expect(sentParams()).toEqual({ ...clean, plant_id: '7' });
      expect(lastQuery().status).toBeUndefined();
      expect(component.hasFilters()).toBeFalse();
    });
  });

  describe('cocina y planta en la misma lista', () => {
    const row = (over: Partial<ProductionListOrder>): ProductionListOrder => ({
      id: 5, site: 'plant', order_number: null, product_id: 1, status: 'draft', planned_qty: 10, created_at: '2026-11-18T04:01:00Z', ...over,
    });
    const shown = (order: ProductionListOrder) =>
      (component.tableActions() ?? []).filter((a) => a.show?.(order)).map((a) => a.label);
    const cell = (key: string, order: ProductionListOrder) =>
      component.tableColumns.find((c) => c.key === key)?.transform?.((order as unknown as Record<string, unknown>)[key], order);

    it('cada fila abre su propio detalle', () => {
      setup({}, [7]);
      component.onRowClick(row({ id: 5, site: 'kitchen' }));
      expect(router.navigate).toHaveBeenCalledWith(['/admin/manufacturing/kitchen/orders', 5]);
      component.onRowClick(row({ id: 6 }));
      expect(router.navigate).toHaveBeenCalledWith(['/admin/manufacturing/orders', 6]);
    });

    it('las de cocina se inician, completan y cancelan desde la fila; las de planta no', () => {
      industries = ['restaurant'];
      setup({}, [7]);
      expect(shown(row({ site: 'kitchen' }))).toEqual(['Iniciar', 'Completar', 'Cancelar']);
      expect(shown(row({ site: 'kitchen', status: 'completed' }))).toEqual([]);
      expect(shown(row({ site: 'kitchen', production_recipe_state: 'missing' }))).toContain('Crear receta');
      expect(shown(row({ site: 'plant' }))).toEqual([]);
    });

    it('completar una orden de cocina registra tandas × rendimiento y recarga la lista', async () => {
      industries = ['restaurant'];
      dialog.prompt.and.resolveTo('3');
      kitchen.complete.and.returnValue(of({}) as never);
      setup({}, [7]);
      // Let the first render finish (it runs ngOnInit again) before counting.
      await new Promise((resolve) => setTimeout(resolve));
      orders.listAll.calls.reset();
      const complete = component.tableActions()?.find((a) => a.label === 'Completar');
      complete?.action(row({ site: 'kitchen', recipe: { id: 1, yield_quantity: 10, yield_unit: 'unidad' } }));
      await new Promise((resolve) => setTimeout(resolve));

      expect(kitchen.complete).toHaveBeenCalledOnceWith(5, { produced_qty: 30 });
      expect(orders.listAll).toHaveBeenCalledTimes(1);
    });

    it('muestra la planta por defecto en las órdenes sin planta, el origen y el día de la tienda', () => {
      setup({}, [7]);
      const order = row({ sale_order: { id: 1, order_number: '1234', state: 'created' }, source: 'order' });
      expect(cell('plant', order)).toBe('Planta 7');
      expect(cell('sale_order', order)).toBe('Pedido 1234');
      expect(cell('sale_order', row({}))).toBe('Almacén');
      expect(cell('created_at', order)).toBe('17/11/2026');
    });

    it('una tienda con cocina y planta elige con qué se produce la orden nueva', () => {
      industries = ['restaurant', 'manufacturing'];
      setup({ plant_id: '7' }, [7, 8]);
      expect(headerIds()).toEqual(['change-plant', 'day:kitchen', 'day:plant', 'create']);

      component.createOrder();
      expect(component.choosingSite()).toBeTrue();
      component.createIn('kitchen');
      expect(router.navigate).toHaveBeenCalledWith(['/admin/manufacturing/kitchen/new'], { queryParams: { plant_id: 7 } });
    });

    it('un restaurante crea directo con receta', () => {
      industries = ['restaurant'];
      setup({}, [7]);
      component.createOrder();
      expect(component.choosingSite()).toBeFalse();
      expect(router.navigate).toHaveBeenCalledWith(['/admin/manufacturing/kitchen/new'], { queryParams: {} });
    });
  });

  describe('«Producción activa» (QUI-1098)', () => {
    beforeEach(() => (industries = ['restaurant']));
    const board = ['/admin/manufacturing/kitchen/active'];

    it('con la sesión abierta entra al tablero sin iniciar otra', async () => {
      setup({}, [7], active(7));
      await component.openActiveBoard('kitchen');
      expect(session.start).not.toHaveBeenCalled();
      expect(router.navigate).toHaveBeenCalledWith(board, { queryParams: {} });
    });

    it('sin sesión y con una planta la inicia y entra', async () => {
      setup({}, [7]);
      await component.openActiveBoard('kitchen');
      expect(session.start).toHaveBeenCalledOnceWith('kitchen');
      expect(router.navigate).toHaveBeenCalledWith(board, { queryParams: {} });
    });

    it('viendo todas las plantas pide elegir una y después entra', async () => {
      setup({ plant_id: 'all' }, [7, 8]);
      await component.openActiveBoard('kitchen');
      expect(component.view()).toBe('choose');
      await component.pickPlant(8);
      expect(router.navigate).toHaveBeenCalledWith(board, { queryParams: { plant_id: 8 } });
    });

    it('si no se puede iniciar muestra el motivo y se queda en la lista', async () => {
      session.start.and.returnValue(throwError(() => 'Sin permiso'));
      setup({}, [7]);
      await component.openActiveBoard('kitchen');
      expect(toast.error).toHaveBeenCalledWith('Sin permiso');
      expect(router.navigate).not.toHaveBeenCalled();
    });
  });
});
