import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, Router } from '@angular/router';
import { signal } from '@angular/core';
import { of, throwError } from 'rxjs';
import { ToastService } from '../../../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency';
import { ProductsService } from '../../../../products/services/products.service';
import { RecipesService } from '../../../recipes/services';
import { ProductionOrdersService, ProductionSessionService } from '../../services';
import { ProductionOrderFormPageComponent } from './production-order-form-page.component';

describe('ProductionOrderFormPageComponent — visible validation (QUI-1041)', () => {
  let fixture: ComponentFixture<ProductionOrderFormPageComponent>;
  let toastError: jasmine.Spy;

  const text = () => ((fixture.nativeElement as HTMLElement).textContent ?? '').replace(/\s+/g, ' ');

  beforeEach(async () => {
    toastError = jasmine.createSpy('error');
    TestBed.configureTestingModule({
      imports: [ProductionOrderFormPageComponent],
      providers: [
        {
          provide: ProductsService,
          useValue: { getProducts: () => of({ data: [{ id: 1, name: 'Masa madre' }] }) },
        },
        { provide: RecipesService, useValue: {} },
        { provide: ProductionOrdersService, useValue: {} },
        { provide: ProductionSessionService, useValue: { plants: signal([]), refresh: () => of(null) } },
        { provide: ToastService, useValue: { error: toastError, success: () => undefined } },
        { provide: Router, useValue: { navigate: () => Promise.resolve(true) } },
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { queryParamMap: convertToParamMap({}) } },
        },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (v: number) => `COP ${v}` },
        },
      ],
    });
    fixture = TestBed.createComponent(ProductionOrderFormPageComponent);
    fixture.detectChanges();
    await fixture.whenStable();
  });

  it('shows no field message before the user interacts', () => {
    expect(text()).not.toContain('Selecciona el producto que vas a producir');
    expect(text()).not.toContain('Las tandas deben ser un número entero mayor o igual a 1');
  });

  it('submitting the empty form shows a message under each invalid field', async () => {
    fixture.componentInstance.onSubmit();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(toastError).toHaveBeenCalledWith('Completa los campos requeridos');
    expect(fixture.componentInstance.productError()).toBe('Selecciona el producto que vas a producir');
    expect(fixture.componentInstance.plannedQtyError()).toBe(
      'Las tandas deben ser un número entero mayor o igual a 1',
    );
    // The recipe stays disabled until a product is chosen: no message for it yet.
    expect(fixture.componentInstance.recipeError()).toBe('');
    expect(text()).toContain('Las tandas deben ser un número entero mayor o igual a 1');
    const errors = Array.from(
      (fixture.nativeElement as HTMLElement).querySelectorAll('app-selector'),
    ).map((el) => (el.textContent ?? '').replace(/\s+/g, ' '));
    expect(errors[0]).toContain('Selecciona el producto que vas a producir');
  });

  it('a non-integer batch count shows the batch message once touched', async () => {
    const qty = fixture.componentInstance.plannedQtyControl;
    qty.setValue(1.5);
    qty.markAsTouched();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(text()).toContain('Las tandas deben ser un número entero mayor o igual a 1');

    qty.setValue(2);
    await fixture.whenStable();
    fixture.detectChanges();
    expect(text()).not.toContain('Las tandas deben ser un número entero mayor o igual a 1');
  });
});

describe('ProductionOrderFormPageComponent — plant of the order (QUI-1532)', () => {
  const NORTE = { id: 3, name: 'Norte', is_default: true };
  const SUR = { id: 4, name: 'Sur', is_default: false };
  let fixture: ComponentFixture<ProductionOrderFormPageComponent>;
  let create: jasmine.Spy;

  const setup = async (
    over: { plants?: (typeof NORTE)[]; link?: string; sessionPlant?: number; fails?: boolean } = {},
  ) => {
    create = jasmine.createSpy('create').and.returnValue(of({ id: 9 }));
    const session = over.sessionPlant ? { state: 'active', plant_id: over.sessionPlant } : null;
    TestBed.configureTestingModule({
      imports: [ProductionOrderFormPageComponent],
      providers: [
        { provide: ProductsService, useValue: { getProducts: () => of({ data: [{ id: 1, name: 'Masa madre' }] }) } },
        {
          provide: RecipesService,
          useValue: { listPaginated: () => of({ data: [{ id: 2, yield_quantity: 10, yield_unit: 'u' }] }) },
        },
        { provide: ProductionOrdersService, useValue: { create } },
        {
          provide: ProductionSessionService,
          useValue: {
            plants: signal(over.plants ?? []),
            refresh: () => (over.fails ? throwError(() => 'sin red') : of(session)),
          },
        },
        { provide: ToastService, useValue: { error: () => undefined, success: () => undefined } },
        { provide: Router, useValue: { navigate: () => Promise.resolve(true) } },
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { queryParamMap: convertToParamMap(over.link ? { plant_id: over.link } : {}) } },
        },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (v: number) => `COP ${v}` },
        },
      ],
    });
    fixture = TestBed.createComponent(ProductionOrderFormPageComponent);
    fixture.detectChanges();
    await fixture.whenStable();
  };
  const fill = () => {
    const page = fixture.componentInstance;
    page.productIdControl.setValue(1);
    page.recipeIdControl.setValue(2);
    page.plannedQtyControl.setValue(1);
  };
  const selectors = () => (fixture.nativeElement as HTMLElement).querySelectorAll('app-selector').length;

  it('with several plants and none chosen, asks for it before creating', async () => {
    await setup({ plants: [NORTE, SUR], link: 'all' });
    expect(selectors()).toBe(3);
    fill();
    fixture.componentInstance.onSubmit();
    expect(create).not.toHaveBeenCalled();
    expect(fixture.componentInstance.plantError()).toBe('Elige la planta donde se produce la orden');

    fixture.componentInstance.plantIdControl.setValue(4);
    fixture.componentInstance.onSubmit();
    expect(create).toHaveBeenCalledOnceWith(jasmine.objectContaining({ plant_id: 4, planned_qty: 10 }));
  });

  it('starts in the plant of the link, else in the one of the open session', async () => {
    await setup({ plants: [NORTE, SUR], link: '4', sessionPlant: 3 });
    expect(fixture.componentInstance.plantIdControl.value).toBe(4);
    TestBed.resetTestingModule();
    await setup({ plants: [NORTE, SUR], sessionPlant: 3 });
    expect(fixture.componentInstance.plantIdControl.value).toBe(3);
  });

  it('with one plant, or without an answer, nothing is asked and the order is created as before', async () => {
    for (const over of [{ plants: [NORTE] }, { fails: true }]) {
      await setup(over);
      expect(selectors()).toBe(2);
      fill();
      fixture.componentInstance.onSubmit();
      expect(create.calls.mostRecent().args[0].plant_id).toBeUndefined();
      TestBed.resetTestingModule();
    }
  });

  it('the plant of an old link is not sent unseen; only when the plants could not be read', async () => {
    for (const [over, sent] of [
      [{ plants: [NORTE], link: '8' }, undefined],
      [{ plants: [], link: '8' }, undefined],
      [{ fails: true, link: '8' }, 8],
    ] as const) {
      await setup({ ...over, plants: 'plants' in over ? [...over.plants] : undefined });
      fill();
      fixture.componentInstance.onSubmit();
      expect(create.calls.mostRecent().args[0].plant_id).toBe(sent);
      TestBed.resetTestingModule();
    }
  });
});
