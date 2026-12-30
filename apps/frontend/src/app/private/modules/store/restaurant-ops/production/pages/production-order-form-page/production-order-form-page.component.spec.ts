import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, Router } from '@angular/router';
import { of } from 'rxjs';
import { ToastService } from '../../../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency';
import { ProductsService } from '../../../../products/services/products.service';
import { RecipesService } from '../../../recipes/services';
import { ProductionOrdersService } from '../../services';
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
