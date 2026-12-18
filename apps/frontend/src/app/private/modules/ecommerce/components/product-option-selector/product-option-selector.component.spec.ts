import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Observable, of, throwError } from 'rxjs';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import {
  EcommerceProductOptionGroup,
  EcommerceProductOptionsService,
} from '../../services/ecommerce-product-options.service';
import { TableContextService } from '../../services/table-context.service';
import {
  OPTION_GROUPS_LOAD_FAILED_MESSAGE,
  ProductOptionSelectorComponent,
  ProductOptionSelectorState,
} from './product-option-selector.component';

describe('ProductOptionSelectorComponent — carga de adiciones fallida (QUI-1290)', () => {
  let fixture: ComponentFixture<ProductOptionSelectorComponent>;
  let getForProduct: jasmine.Spy<(id: number) => Observable<EcommerceProductOptionGroup[]>>;
  let states: ProductOptionSelectorState[];
  const isActive = signal(false);
  const GROUP: EcommerceProductOptionGroup = {
    id: 1,
    name: 'Cubierta',
    min_select: 1,
    max_select: 1,
    is_required: true,
    scope: 'per_unit',
    options: [{ id: 11, name: 'Chocolate', price_delta: '0' }],
  };

  beforeEach(() => {
    isActive.set(false);
    states = [];
    getForProduct = jasmine.createSpy('getForProduct');
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: EcommerceProductOptionsService, useValue: { getForProduct } },
        { provide: TableContextService, useValue: { isActive } },
        { provide: CurrencyFormatService, useValue: { format: (v: number) => String(v) } },
      ],
    });
  });

  async function mount(): Promise<void> {
    fixture = TestBed.createComponent(ProductOptionSelectorComponent);
    fixture.componentRef.setInput('productId', 70);
    fixture.componentInstance.stateChange.subscribe((s) => states.push(s));
    await fixture.whenStable();
  }
  const last = () => states[states.length - 1];
  /** Misma regla que usan el detalle y la vista rápida. */
  const blocked = () => last().hasGroups && !last().valid;
  const el = () => fixture.nativeElement as HTMLElement;

  it('avisa, no deja agregar y permite reintentar', async () => {
    getForProduct.and.returnValue(throwError(() => new Error('red')));
    await mount();
    expect(blocked()).toBeTrue();
    expect(el().querySelector('[role=alert]')?.textContent).toContain(
      OPTION_GROUPS_LOAD_FAILED_MESSAGE,
    );

    getForProduct.and.returnValue(of([GROUP]));
    el().querySelector<HTMLButtonElement>('button')!.click();
    await fixture.whenStable();
    expect(getForProduct).toHaveBeenCalledTimes(2);
    expect(el().querySelector('[role=alert]')).toBeNull();
    expect(el().textContent).toContain('Cubierta');
    expect(blocked()).toBeTrue(); // falta elegir el obligatorio

    fixture.componentInstance.toggle(GROUP, 11);
    await fixture.whenStable();
    expect(blocked()).toBeFalse();
    expect(last().selection?.option_ids).toEqual([11]);
  });

  it('reintento sin grupos: se puede agregar', async () => {
    getForProduct.and.returnValue(throwError(() => new Error('red')));
    await mount();
    getForProduct.and.returnValue(of([]));
    fixture.componentInstance.load();
    await fixture.whenStable();
    expect(blocked()).toBeFalse();
    expect(el().textContent?.trim()).toBe('');
  });

  it('en mesa no consulta adiciones ni bloquea', async () => {
    isActive.set(true);
    await mount();
    expect(getForProduct).not.toHaveBeenCalled();
    expect(blocked()).toBeFalse();
  });
});
