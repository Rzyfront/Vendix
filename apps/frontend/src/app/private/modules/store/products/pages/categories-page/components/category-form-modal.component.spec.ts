import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { CategoryFormModalComponent } from './category-form-modal.component';
import { CategoriesService } from '../../../services/categories.service';
import { ToastService } from '../../../../../../../shared/components/index';
import { ProductCategory } from '../../../interfaces';

/**
 * C5 (r5 H12) — revenue account of a product category: emptying the selector
 * on edit sends null (back to the default mapping); a category that never had
 * an account does not send the field.
 */
describe('CategoryFormModalComponent · cuenta de ingreso de la categoría', () => {
  function setup(category: ProductCategory | null) {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: CategoriesService, useValue: {} },
        { provide: ToastService, useValue: { error: jasmine.createSpy('error') } },
      ],
    });
    TestBed.overrideComponent(CategoryFormModalComponent, {
      set: { template: '', imports: [] },
    });
    const fixture = TestBed.createComponent(CategoryFormModalComponent);
    fixture.componentRef.setInput('category', category);
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    const component = fixture.componentInstance;
    const emitted: unknown[] = [];
    component.save.subscribe((payload) => emitted.push(payload));
    return { component, emitted };
  }

  it('editar y vaciar la cuenta envía null', () => {
    const { component, emitted } = setup({
      id: 3,
      name: 'Bebidas',
      account_code: '413505',
    } as unknown as ProductCategory);
    component.form.patchValue({ account_code: null });
    component.onSubmit();
    expect((emitted[0] as { account_code?: string | null }).account_code).toBeNull();
  });

  it('crear sin cuenta no envía el campo; con cuenta la envía', () => {
    const { component, emitted } = setup(null);
    component.form.patchValue({ name: 'Snacks' });
    component.onSubmit();
    expect('account_code' in (emitted[0] as object)).toBeFalse();
    component.form.patchValue({ account_code: '413510' });
    component.onSubmit();
    expect((emitted[1] as { account_code?: string | null }).account_code).toBe('413510');
  });
});
