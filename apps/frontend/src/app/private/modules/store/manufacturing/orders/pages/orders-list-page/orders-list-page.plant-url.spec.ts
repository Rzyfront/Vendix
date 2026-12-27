import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { of } from 'rxjs';
import { OrdersListPageComponent } from './orders-list-page.component';
import {
  ManufacturingFormulasService,
  ManufacturingOrdersService,
  ManufacturingPlantsService,
} from '../../../services';
import { ProductionSseService } from '../../../../restaurant-ops/production/services/production-sse.service';
import { ToastService } from '../../../../../../../shared/components/index';

/**
 * QUI-1065 — el filtro por planta de la lista de órdenes de producción vive en
 * `?plant_id=`: sobrevive a recargas y enlaces compartidos, y al quitarlo el
 * enlace queda limpio. Los demás filtros también viajan ahí.
 */
describe('OrdersListPageComponent filtro por planta en la URL (QUI-1065)', () => {
  let component: OrdersListPageComponent;
  let orders: jasmine.SpyObj<ManufacturingOrdersService>;
  let plants: jasmine.SpyObj<ManufacturingPlantsService>;
  let router: { navigate: jasmine.Spy; routerState: { snapshot: { root: { queryParams: Record<string, string> } } } };

  const plant = (id: number) => ({ id, name: `Planta ${id}`, is_active: true });
  const lastQuery = () => orders.listPaginated.calls.mostRecent().args[0] ?? {};

  const sentParams = () => router.navigate.calls.mostRecent().args[1].queryParams;
  const clean = { search: null, status: null, product_id: null, plant_id: null, due_start: null, due_end: null, page: null };

  const setup = (query: Record<string, string>, plantIds: number[]) => {
    router.routerState.snapshot.root.queryParams = query;
    plants.list.and.returnValue(of(plantIds.map(plant) as any));
    component = TestBed.createComponent(OrdersListPageComponent).componentInstance;
    component.ngOnInit();
  };

  beforeEach(async () => {
    orders = jasmine.createSpyObj('ManufacturingOrdersService', ['listPaginated']);
    orders.listPaginated.and.returnValue(of({ data: [], meta: { total: 0 } } as any));
    plants = jasmine.createSpyObj('ManufacturingPlantsService', ['list']);
    router = {
      navigate: jasmine.createSpy('navigate').and.resolveTo(true),
      routerState: { snapshot: { root: { queryParams: {} } } },
    };

    await TestBed.configureTestingModule({
      imports: [OrdersListPageComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: ManufacturingOrdersService, useValue: orders },
        { provide: ManufacturingFormulasService, useValue: { listProducts: () => of([]) } },
        { provide: ManufacturingPlantsService, useValue: plants },
        { provide: ProductionSseService, useValue: { listen: () => {} } },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['error', 'success']) },
        { provide: Router, useValue: router },
      ],
    })
      .overrideComponent(OrdersListPageComponent, { set: { template: '', imports: [] } })
      .compileComponents();
  });

  it('al abrir el enlace con ?plant_id= la lista sale ya filtrada y el selector marcado', () => {
    setup({ plant_id: '7' }, [7, 8]);

    expect(orders.listPaginated).toHaveBeenCalledTimes(1);
    expect(lastQuery().plant_id).toBe(7);
    expect(component.plantFilter()).toBe(7);
    expect(component.filterValues['plant_id']).toBe('7');
    expect(router.navigate).not.toHaveBeenCalled();
  });

  it('elegir una planta la escribe en el enlace sin apilar historial', () => {
    setup({}, [7, 8]);

    component.onFilterChange({ plant_id: '8' });

    expect(lastQuery().plant_id).toBe(8);
    expect(router.navigate).toHaveBeenCalledOnceWith([], jasmine.objectContaining({
      queryParams: { ...clean, plant_id: '8' },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    }));
  });

  it('quitar la planta (Todas) o limpiar filtros deja el enlace sin filtro', () => {
    setup({ plant_id: '7' }, [7, 8]);

    component.onFilterChange({ plant_id: '' });
    expect(router.navigate).toHaveBeenCalledTimes(1);
    expect(sentParams()).toEqual(clean);
    expect(lastQuery().plant_id).toBeUndefined();

    component.onFilterChange({ plant_id: '7' });
    router.navigate.calls.reset();
    component.clearFilters();
    expect(router.navigate).toHaveBeenCalledTimes(1);
    expect(sentParams()).toEqual(clean);
    expect(lastQuery().plant_id).toBeUndefined();
  });

  it('los demás filtros también quedan en el enlace', () => {
    setup({}, [7, 8]);

    component.onFilterChange({ status: 'draft' });

    expect(lastQuery().status).toBe('draft');
    expect(sentParams()).toEqual({ ...clean, status: 'draft' });
  });

  it('una planta del enlace que no es de la tienda se ignora y se ven todas', () => {
    setup({ plant_id: '99' }, [7, 8]);

    expect(component.plantFilter()).toBeNull();
    expect(component.filterValues['plant_id']).toBeUndefined();
    expect(lastQuery().plant_id).toBeUndefined();
    expect(router.navigate).toHaveBeenCalledTimes(1);
    expect(sentParams()).toEqual(clean);
  });

  it('con una sola planta (el filtro no se muestra) el enlace no deja la lista filtrada', () => {
    setup({ plant_id: '7' }, [7]);

    expect(component.plantFilter()).toBeNull();
    expect(lastQuery().plant_id).toBeUndefined();
  });

  it('un plant_id no numérico se ignora sin filtrar', () => {
    setup({ plant_id: 'abc' }, [7, 8]);

    expect(component.plantFilter()).toBeNull();
    expect(orders.listPaginated).toHaveBeenCalledTimes(1);
    expect(lastQuery().plant_id).toBeUndefined();
  });
});
