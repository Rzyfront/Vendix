import { NO_ERRORS_SCHEMA } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { BehaviorSubject, Subject, of } from 'rxjs';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import {
  DialogService,
  StickyHeaderComponent,
  ToastService,
  TooltipComponent,
} from '../../../../../../../shared/components/index';
import { CompleteOrderModalComponent } from '../../components/complete-order-modal/complete-order-modal.component';
import { ManufacturingOrder } from '../../../interfaces';
import { ManufacturingOrdersService, ManufacturingSettingsService } from '../../../services';
import { ProductionOrdersService } from '../../../../restaurant-ops/production/services/production-orders.service';
import { ProductionSseService } from '../../../../restaurant-ops/production/services/production-sse.service';
import { OrderDetailPageComponent } from './order-detail-page.component';

/**
 * S27 / S23 (release #1134): el detalle de la orden de Planta.
 *  - al cambiar `:id` en la misma instancia, una carga anterior no pisa la actual;
 *  - la venta ligada no pide el endpoint de restaurante en una tienda sin restaurante.
 */
describe('OrderDetailPageComponent (Planta) — S27 / S23', () => {
  let params$: BehaviorSubject<ReturnType<typeof convertToParamMap>>;
  let requests: Record<number, Subject<ManufacturingOrder>>;
  let restaurantGetById: jasmine.Spy;
  let isRestaurant: boolean;
  let navigate: jasmine.Spy;

  const orderOf = (id: number, extra: Partial<ManufacturingOrder> = {}) =>
    ({
      id,
      status: 'completed',
      order_id: null,
      ...extra,
    }) as unknown as ManufacturingOrder;

  const create = () => {
    const fixture = TestBed.createComponent(OrderDetailPageComponent);
    fixture.componentInstance.ngOnInit();
    return fixture.componentInstance;
  };

  beforeEach(() => {
    params$ = new BehaviorSubject(convertToParamMap({ id: '1' }));
    requests = { 1: new Subject(), 2: new Subject() };
    restaurantGetById = jasmine.createSpy('restaurantGetById').and.returnValue(of({}));
    isRestaurant = false;
    navigate = jasmine.createSpy('navigate');

    TestBed.configureTestingModule({
      providers: [
        { provide: ActivatedRoute, useValue: { paramMap: params$.asObservable() } },
        { provide: Router, useValue: { navigate } },
        {
          provide: ManufacturingOrdersService,
          useValue: {
            getById: (id: number) => requests[id].asObservable(),
            getShortages: () => of([]),
          },
        },
        {
          provide: ManufacturingSettingsService,
          useValue: { get: () => of({ lot_required: false }) },
        },
        { provide: ProductionOrdersService, useValue: { getById: restaurantGetById } },
        { provide: ProductionSseService, useValue: { listen: () => undefined } },
        { provide: AuthFacade, useValue: { isRestaurant: () => isRestaurant } },
        { provide: ToastService, useValue: { error: () => undefined, success: () => undefined } },
        { provide: DialogService, useValue: { confirm: () => Promise.resolve(false) } },
      ],
    });
  });

  it('al pasar de la orden 1 a la 2, la respuesta tardía de la 1 no pisa la 2', () => {
    const page = create();
    params$.next(convertToParamMap({ id: '2' }));

    requests[2].next(orderOf(2));
    requests[1].next(orderOf(1));

    expect(page.order()?.id).toBe(2);
    expect(page.isLoading()).toBeFalse();
  });

  it('al cambiar de orden se limpia la anterior mientras carga la nueva', () => {
    const page = create();
    requests[1].next(orderOf(1));
    expect(page.order()?.id).toBe(1);

    params$.next(convertToParamMap({ id: '2' }));
    expect(page.order()).toBeNull();
    expect(page.isLoading()).toBeTrue();

    requests[2].next(orderOf(2));
    expect(page.order()?.id).toBe(2);
  });

  it('muestra las cantidades como el panel del día: es-CO con hasta 4 decimales', () => {
    const page = create();
    expect(page.num('1234.5000')).toBe('1.234,5');
    expect(page.num(0.0025)).toBe('0,0025');
    expect(page.num(10)).toBe('10');
    expect(page.num(null)).toBe('—');
  });

  it('un :id inválido vuelve a la lista sin pedir nada', () => {
    params$.next(convertToParamMap({ id: 'abc' }));
    create();
    expect(navigate).toHaveBeenCalledWith(['/admin/manufacturing/orders']);
  });

  it('S23: en una tienda sin restaurante la venta ligada no usa el endpoint de restaurante', () => {
    const page = create();
    requests[1].next(
      orderOf(1, {
        order_id: 77,
        sale_order: { id: 77, order_number: 'ORD-77', state: 'processing' },
      }),
    );
    expect(restaurantGetById).not.toHaveBeenCalled();
    expect(page.saleDetail()?.sale_order?.order_number).toBe('ORD-77');
  });

  describe('indicadores cortos con tooltip', () => {
    let fixture: ComponentFixture<OrderDetailPageComponent>;
    const render = (order: ManufacturingOrder, shortages: { missing: number }[] = []) => {
      TestBed.overrideComponent(OrderDetailPageComponent, {
        remove: { imports: [StickyHeaderComponent, CompleteOrderModalComponent] },
        add: { schemas: [NO_ERRORS_SCHEMA] },
      });
      fixture = TestBed.createComponent(OrderDetailPageComponent);
      fixture.detectChanges();
      requests[1].next(order);
      fixture.componentInstance.shortages.set(
        shortages.map((s, i) => ({ product_id: i + 1, name: 'Harina', required: 2, available: 1, ...s })) as never,
      );
      fixture.detectChanges();
      return fixture.nativeElement as HTMLElement;
    };
    const tooltipOf = (pill: Element | null | undefined): string =>
      fixture.debugElement
        .queryAll(By.directive(TooltipComponent))
        .find((d) => !!pill && (d.nativeElement as HTMLElement).contains(pill))
        ?.componentInstance.content() ?? '';

    it('con faltantes muestra la píldora «Faltan insumos» y el motivo en el tooltip', () => {
      const el = render(orderOf(1, { status: 'released' }), [{ missing: 1 }]);
      const pill = el.querySelector('[data-testid="shortages-pill"]');
      expect(pill?.textContent?.trim()).toBe('Faltan insumos');
      expect(tooltipOf(pill)).toContain('Hay insumos sin stock suficiente para producir esta orden');
      expect(el.querySelector('[data-testid="stock-ok-pill"]')).toBeNull();
    });

    it('sin faltantes muestra la píldora «Stock completo»', () => {
      const el = render(orderOf(1, { status: 'released' }));
      const pill = el.querySelector('[data-testid="stock-ok-pill"]');
      expect(pill?.textContent?.trim()).toBe('Stock completo');
      expect(tooltipOf(pill)).toContain('Hay stock suficiente de todos los insumos');
    });

    it('una planta inactiva se marca con la píldora «Inactiva»', () => {
      const el = render(orderOf(1, { plant: { id: 3, name: 'Norte', is_active: false } } as never));
      const pill = el.querySelector('[data-testid="plant-inactive-pill"]');
      expect(pill?.textContent?.trim()).toBe('Inactiva');
      expect(tooltipOf(pill)).toContain('La planta de esta orden está inactiva');
    });

    it('sin líneas de insumos lo dice en corto', () => {
      const el = render(orderOf(1));
      expect(el.textContent).toContain('Sin líneas de insumos');
    });
  });

  it('S23: en una tienda de restaurante la venta ligada se lee como antes', () => {
    isRestaurant = true;
    create();
    requests[1].next(orderOf(1, { order_id: 77 }));
    expect(restaurantGetById).toHaveBeenCalledWith(1);
  });
});
