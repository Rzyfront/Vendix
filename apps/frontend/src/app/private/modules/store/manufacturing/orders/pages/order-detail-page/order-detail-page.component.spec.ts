import { NO_ERRORS_SCHEMA, type DebugElement } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { BehaviorSubject, Subject, of, throwError } from 'rxjs';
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
  let saleDetailOf: jasmine.Spy;
  let sseReload: (() => void) | null;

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
    saleDetailOf = jasmine.createSpy('getSaleDetail').and.returnValue(throwError(() => 'sin red'));
    sseReload = null;

    TestBed.configureTestingModule({
      providers: [
        { provide: ActivatedRoute, useValue: { paramMap: params$.asObservable() } },
        { provide: Router, useValue: { navigate } },
        {
          provide: ManufacturingOrdersService,
          useValue: {
            getById: (id: number) => requests[id].asObservable(),
            getShortages: () => of([]),
            getSaleDetail: saleDetailOf,
          },
        },
        {
          provide: ManufacturingSettingsService,
          useValue: { get: () => of({ lot_required: false }) },
        },
        { provide: ProductionOrdersService, useValue: { getById: restaurantGetById } },
        {
          provide: ProductionSseService,
          useValue: {
            listen: (_ref: unknown, cb: () => void) => {
              sseReload = cb;
            },
          },
        },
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

  it('QUI-1011: en cualquier estado ofrece «Imprimir documentación del lote» y al pulsarlo abre el documento', () => {
    const page = create();
    expect(page.headerActions().find((a) => a.id === 'batch_document')?.visible).toBeFalse();

    for (const status of ['draft', 'in_progress', 'completed', 'cancelled']) {
      requests[1].next(orderOf(1, { status } as Partial<ManufacturingOrder>));
      const action = page.headerActions().find((a) => a.id === 'batch_document');
      expect(action?.label).toBe('Imprimir documentación del lote');
      expect(action?.icon).toBe('printer');
      expect(action?.visible).withContext(status).toBeTrue();
    }

    expect(page.batchDocumentOpen()).toBeFalse();
    page.onHeaderAction('batch_document');
    expect(page.batchDocumentOpen()).toBeTrue();
  });

  it('un :id inválido vuelve a la lista sin pedir nada', () => {
    params$.next(convertToParamMap({ id: 'abc' }));
    create();
    expect(navigate).toHaveBeenCalledWith(['/admin/manufacturing/orders'], { queryParams: undefined });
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

  it('notas siempre visibles: en una tienda solo de Planta trae la nota de la orden y las líneas con su nota', () => {
    saleDetailOf.and.returnValue(
      of({
        sale_order: {
          id: 77, order_number: 'ORD-77', state: 'processing',
          customer_name: 'Ana Ruiz', due_at: null, notes: 'Empacar por separado',
        },
        order_lines: [{ order_item_id: 501, quantity: 2, notes: 'Sin nueces', addons: [] }],
      }),
    );
    const page = create();
    requests[1].next(
      orderOf(1, { order_id: 77, sale_order: { id: 77, order_number: 'ORD-77', state: 'processing' } }),
    );

    expect(saleDetailOf).toHaveBeenCalledWith(1);
    expect(restaurantGetById).not.toHaveBeenCalled();
    expect(page.saleDetail()?.sale_order?.notes).toBe('Empacar por separado');
    expect(page.saleDetail()?.order_lines?.[0].notes).toBe('Sin nueces');
  });

  it('notas siempre visibles: en una tienda de restaurante también lee la venta por el endpoint de Planta', () => {
    isRestaurant = true;
    saleDetailOf.and.returnValue(
      of({
        sale_order: { id: 77, order_number: 'ORD-77', state: 'processing', notes: 'Sin cebolla' },
        order_lines: [],
      }),
    );
    const page = create();
    requests[1].next(orderOf(1, { order_id: 77 }));

    expect(saleDetailOf).toHaveBeenCalledWith(1);
    expect(restaurantGetById).not.toHaveBeenCalled();
    expect(page.saleDetail()?.sale_order?.notes).toBe('Sin cebolla');
  });

  it('notas siempre visibles: si el endpoint de Planta falla, queda el enlace a la venta', () => {
    isRestaurant = true;
    const page = create();
    requests[1].next(
      orderOf(1, { order_id: 77, sale_order: { id: 77, order_number: 'ORD-77', state: 'processing' } }),
    );

    expect(page.saleDetail()?.sale_order?.order_number).toBe('ORD-77');
  });

  it('notas siempre visibles: una recarga silenciosa por SSE no borra la nota mientras llega la respuesta', () => {
    const detail = {
      sale_order: {
        id: 77, order_number: 'ORD-77', state: 'processing',
        customer_name: 'Ana Ruiz', due_at: null, notes: 'Empacar por separado',
      },
      order_lines: [{ order_item_id: 501, quantity: 2, notes: 'Sin nueces', addons: [] }],
    };
    const pending = new Subject<typeof detail>();
    saleDetailOf.and.returnValue(of(detail));
    const page = create();
    const order = orderOf(1, {
      order_id: 77,
      sale_order: { id: 77, order_number: 'ORD-77', state: 'processing' },
    });
    requests[1].next(order);
    expect(page.saleDetail()?.sale_order?.notes).toBe('Empacar por separado');

    // SSE: la misma orden cambia y se recarga en silencio.
    saleDetailOf.and.returnValue(pending.asObservable());
    expect(sseReload).not.toBeNull();
    sseReload!();
    requests[1].next(order);

    // Mientras la venta vuelve a cargar, la nota y las líneas siguen en pantalla.
    expect(page.saleDetail()?.sale_order?.notes).toBe('Empacar por separado');
    expect(page.saleDetail()?.order_lines?.[0].notes).toBe('Sin nueces');

    pending.next({ ...detail, sale_order: { ...detail.sale_order, notes: 'Nota nueva' } });
    expect(page.saleDetail()?.sale_order?.notes).toBe('Nota nueva');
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
        .find((d: DebugElement) => !!pill && (d.nativeElement as HTMLElement).contains(pill))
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
});
