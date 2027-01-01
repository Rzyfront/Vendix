import { TestBed, ComponentFixture } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { Router } from '@angular/router';
import { of, throwError } from 'rxjs';
import { DialogService, ToastService, TooltipComponent } from '../../../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency';
import { ProductionOrder, ProductionOrderLine } from '../../interfaces';
import { ProductionOrdersService } from '../../services/production-orders.service';
import { ProductionSseService } from '../../services/production-sse.service';
import { ProductionOrderDetailComponent } from './production-order-detail.component';

describe('ProductionOrderDetailComponent — S3 supplies table', () => {
  let fixture: ComponentFixture<ProductionOrderDetailComponent>;
  let getById: jasmine.Spy;
  let complete: jasmine.Spy;

  const line = (extra: Partial<ProductionOrderLine> = {}): ProductionOrderLine => ({
    id: 1,
    component_product_id: 10,
    planned_qty: 4,
    consumed_qty: 3,
    unit_cost: 1500,
    total_cost: 4500,
    component_product: { id: 10, name: 'Harina', sku: null, stock_unit: 'kg' },
    ...extra,
  });

  const orderOf = (extra: Partial<ProductionOrder> = {}): ProductionOrder =>
    ({
      id: 7,
      store_id: 1,
      product_id: 2,
      recipe_id: 3,
      planned_qty: 2,
      status: 'in_progress',
      source: 'order',
      order_number: 'PO-7',
      product: { id: 2, name: 'Pan' },
      lines: [],
      created_at: '2026-11-11T10:00:00Z',
      updated_at: '2026-11-11T10:00:00Z',
      ...extra,
    }) as ProductionOrder;

  const root = () => fixture.nativeElement as HTMLElement;
  const tooltipOf = (pill: Element | null | undefined): string =>
    fixture.debugElement
      .queryAll(By.directive(TooltipComponent))
      .find((d) => !!pill && (d.nativeElement as HTMLElement).contains(pill))
      ?.componentInstance.content() ?? '';
  const text = () => (root().textContent ?? '').replace(/\s+/g, ' ');
  const headers = () => Array.from(root().querySelectorAll('th')).map((th) => (th.textContent ?? '').trim());

  const render = async (order: ProductionOrder) => {
    getById.and.returnValue(of(order));
    fixture = TestBed.createComponent(ProductionOrderDetailComponent);
    fixture.componentRef.setInput('orderId', 7);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };

  beforeEach(() => {
    getById = jasmine.createSpy('getById');
    complete = jasmine.createSpy('complete');
    TestBed.configureTestingModule({
      providers: [
        { provide: ProductionOrdersService, useValue: { getById, complete } },
        { provide: ProductionSseService, useValue: { listen: () => undefined } },
        { provide: Router, useValue: { navigate: () => Promise.resolve(true) } },
        { provide: ToastService, useValue: { success: () => undefined, error: () => undefined, warning: () => undefined } },
        { provide: DialogService, useValue: { confirm: () => Promise.resolve(true) } },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (v: number) => `COP ${v}` },
        },
      ],
    });
  });

  it('renders the planned vs consumed table with cost columns', async () => {
    await render(orderOf({ status: 'completed', lines: [line()] }));

    expect(text()).toContain('Insumos: planificado vs consumido');
    expect(headers()).toEqual(['Insumo', 'Planificado', 'Consumido', 'Costo unit.', 'Costo total']);
    expect(text()).toContain('Harina');
    expect(text()).toContain('COP 1500');
    expect(text()).toContain('COP 4500');
    expect(text()).not.toContain('Sin desglose de consumo');
  });

  it('QUI-1532: says the plant of the order, and nothing in a store without plants', async () => {
    await render(orderOf({ plant: { id: 4, name: 'Norte' } }));
    expect(root().querySelector('[data-testid="order-plant"]')?.textContent?.trim()).toBe('Planta: Norte');

    await render(orderOf({ plant: null }));
    expect(root().querySelector('[data-testid="order-plant"]')).toBeNull();
  });

  it('shows planned and consumed like the day panel: es-CO, up to 4 decimals', async () => {
    await render(
      orderOf({
        status: 'completed',
        lines: [line({ planned_qty: '1234.5000', consumed_qty: 0.0025 })],
      }),
    );

    expect(text()).toContain('1.234,5');
    expect(text()).toContain('0,0025');
  });

  it('marks a line without a current recipe with the short "Sin receta" pill and explains it in the tooltip', async () => {
    await render(orderOf({ production_recipe_state: 'missing' } as Partial<ProductionOrder>));

    const pill = root().querySelector('[data-testid="missing-recipe-pill"]');
    expect(pill?.textContent?.trim()).toBe('Sin receta');
    expect(tooltipOf(pill)).toContain('Esta línea va a producción y no tiene receta vigente');
    expect(text()).toContain('Crear receta');
  });

  it('shows no recipe pill when the recipe is current', async () => {
    await render(orderOf());
    expect(root().querySelector('[data-testid="missing-recipe-pill"]')).toBeNull();
  });

  it('says "Sin desglose de consumo" when the order has no lines', async () => {
    await render(orderOf({ status: 'completed', lines: [] }));

    expect(text()).toContain('Sin desglose de consumo');
    expect(root().querySelector('table')).toBeNull();
  });

  it('says "Sin desglose de consumo" when the response carries no lines field', async () => {
    await render(orderOf({ lines: undefined }));
    expect(text()).toContain('Sin desglose de consumo');
  });

  it('refetches the order after finishing it so the table updates in place', async () => {
    await render(orderOf({ lines: [line({ consumed_qty: 0, total_cost: null, unit_cost: null })] }));
    expect(getById).toHaveBeenCalledTimes(1);

    complete.and.returnValue(of(orderOf({ status: 'completed' })));
    getById.and.returnValue(
      of(orderOf({ status: 'completed', lines: [line({ consumed_qty: 4, total_cost: 6000 })] })),
    );

    await fixture.componentInstance.complete();
    fixture.detectChanges();

    expect(complete).toHaveBeenCalledWith(7, { produced_qty: 2 });
    expect(getById).toHaveBeenCalledTimes(2);
    expect(text()).toContain('COP 6000');
  });
});

describe('ProductionOrderDetailComponent — one dialog per action (QUI-1041)', () => {
  let fixture: ComponentFixture<ProductionOrderDetailComponent>;
  let confirm: jasmine.Spy;
  let start: jasmine.Spy;
  let cancel: jasmine.Spy;
  let toastError: jasmine.Spy;
  let answer: (ok: boolean) => void;

  const order = {
    id: 7,
    store_id: 1,
    product_id: 2,
    recipe_id: 3,
    planned_qty: 2,
    status: 'draft',
    source: 'manual',
    order_number: 'PO-7',
    product: { id: 2, name: 'Pan' },
    lines: [],
    created_at: '2026-11-11T10:00:00Z',
    updated_at: '2026-11-11T10:00:00Z',
  } as unknown as ProductionOrder;

  beforeEach(async () => {
    confirm = jasmine.createSpy('confirm').and.callFake(
      () => new Promise<boolean>((resolve) => (answer = resolve)),
    );
    start = jasmine.createSpy('start');
    cancel = jasmine.createSpy('cancel');
    toastError = jasmine.createSpy('error');
    TestBed.configureTestingModule({
      providers: [
        { provide: ProductionOrdersService, useValue: { getById: () => of(order), start, cancel } },
        { provide: ProductionSseService, useValue: { listen: () => undefined } },
        { provide: Router, useValue: { navigate: () => Promise.resolve(true) } },
        {
          provide: ToastService,
          useValue: { success: () => undefined, error: toastError, warning: () => undefined },
        },
        { provide: DialogService, useValue: { confirm } },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (v: number) => `COP ${v}` },
        },
      ],
    });
    fixture = TestBed.createComponent(ProductionOrderDetailComponent);
    fixture.componentRef.setInput('orderId', 7);
    fixture.detectChanges();
    await fixture.whenStable();
  });

  it('a double click on «Iniciar» opens a single confirm dialog', async () => {
    start.and.returnValue(of(order));
    const first = fixture.componentInstance.start();
    const second = fixture.componentInstance.start();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(fixture.componentInstance.dialogOpen()).toBeTrue();

    answer(true);
    await Promise.all([first, second]);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('a double click on «Cancelar» opens a single confirm dialog', async () => {
    void fixture.componentInstance.cancel();
    void fixture.componentInstance.cancel();
    expect(confirm).toHaveBeenCalledTimes(1);
    answer(false);
  });

  it('dismissing the dialog releases the guard so the action can be tried again', async () => {
    const first = fixture.componentInstance.start();
    answer(false);
    await first;
    expect(fixture.componentInstance.dialogOpen()).toBeFalse();
    expect(start).not.toHaveBeenCalled();

    void fixture.componentInstance.start();
    expect(confirm).toHaveBeenCalledTimes(2);
    answer(false);
  });

  it('a backend rejection (409) shows its message on screen', async () => {
    start.and.returnValue(throwError(() => 'La orden ya está en producción'));
    const run = fixture.componentInstance.start();
    answer(true);
    await run;
    expect(toastError).toHaveBeenCalledWith('La orden ya está en producción');
    expect(fixture.componentInstance.busy()).toBeFalse();
  });
});
