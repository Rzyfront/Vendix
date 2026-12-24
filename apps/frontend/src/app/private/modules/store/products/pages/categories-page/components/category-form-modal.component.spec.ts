import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { CategoryFormModalComponent } from './category-form-modal.component';
import { CategoriesService } from '../../../services/categories.service';
import { ToastService } from '../../../../../../../shared/components/index';
import { ProductCategory } from '../../../interfaces';
import { of } from 'rxjs';
import { REVENUE_ACCOUNT_PREFIXES } from '../../../../../../../shared/utils/account-prefixes';
import { AccountMappingDefaultsService } from '../../../../../../../shared/services/account-mapping-defaults.service';

/**
 * C5 (r5 H12) — revenue account of a product category: emptying the selector
 * on edit sends null (back to the default mapping); a category that never had
 * an account does not send the field.
 */
describe('CategoryFormModalComponent · cuenta de ingreso de la categoría', () => {
  function setup(category: ProductCategory | null, status?: string, posAccount = '413595') {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: CategoriesService, useValue: {} },
        {
          provide: AccountMappingDefaultsService,
          useValue: {
            storeRows: () =>
              of([
                {
                  mapping_key: 'invoice.validated.revenue',
                  account_code: '413595',
                  effective_account_code: '413595',
                  effective_account_name: 'Venta de otros',
                  account_status: status,
                },
                { mapping_key: 'payment.received.revenue', account_code: posAccount },
              ]),
          },
        },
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

  it('L46: pasa al selector la cuenta efectiva del mapeo para leer «Por defecto: …»', () => {
    const { component } = setup(null);
    expect(component.defaultAccount()).toEqual({ code: '413595', name: 'Venta de otros' });
  });

  it('QUI-1234: avisa solo si otro canal de venta usa otra cuenta', () => {
    expect(setup(null).component.revenueChannelNotice()).toBeNull();
    TestBed.resetTestingModule();
    expect(setup(null, undefined, '413510').component.revenueChannelNotice()).toContain(
      'ventas sin factura (413510)',
    );
  });

  it('L50: los prefijos de ingreso salen del util compartido', () => {
    const { component } = setup(null);
    expect(component.revenueAccountPrefixes).toBe(REVENUE_ACCOUNT_PREFIXES);
  });

  it('R4: con el mapeo bloqueado no hay cuenta heredada y sí aviso', () => {
    const { component } = setup(null, 'meaning_mismatch');
    expect(component.defaultAccount()).toBeNull();
    expect(component.defaultAccountProblem()).toBe(
      'La cuenta por defecto no sirve: los asientos irán a Partidas por clasificar. Corrígela en Mapeos.',
    );
  });
});
