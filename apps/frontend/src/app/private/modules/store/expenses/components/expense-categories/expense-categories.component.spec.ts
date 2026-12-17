import { ElementRef, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Store } from '@ngrx/store';
import { provideMockStore } from '@ngrx/store/testing';
import { provideMockActions } from '@ngrx/effects/testing';
import { Action } from '@ngrx/store';
import { By } from '@angular/platform-browser';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { TenantFacade } from '../../../../../../core/store/tenant/tenant.facade';
import { ItemListComponent, TableComponent } from '../../../../../../shared/components/index';
import { accountDisplayColors, RED } from '../../../../../../shared/testing/account-display-colors';
import { Subject, of } from 'rxjs';
import { AccountMappingDefaultsService } from '../../../../../../shared/services/account-mapping-defaults.service';

import { ExpenseCategoriesComponent } from './expense-categories.component';
import {
  selectExpenseCategories,
  selectExpenseCategoriesLoading,
} from '../../state/selectors/expenses.selectors';
import * as ExpensesActions from '../../state/actions/expenses.actions';
import { ExpenseCategory } from '../../interfaces/expense.interface';

/**
 * C4 — una categoría de gasto se crea y se edita con su cuenta contable
 * opcional; vacía, viaja como null (la categoría vuelve al mapeo por defecto).
 */
describe('ExpenseCategoriesComponent · cuenta contable de la categoría (C4)', () => {
  function setup(status?: string, rendered: ExpenseCategory[] | null = null) {
    const actions$ = new Subject<Action>();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideMockActions(() => actions$),
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: TenantFacade,
          useValue: { getCurrentDomainConfig: () => null, getCurrentStoreId: () => null },
        },
        {
          provide: AccountMappingDefaultsService,
          useValue: {
            storeRows: () =>
              of([
                {
                  mapping_key: 'expense.approved.expense',
                  account_code: '519595',
                  effective_account_code: '519595',
                  effective_account_name: 'Otros',
                  account_status: status,
                },
              ]),
          },
        },
        provideMockStore({
          selectors: [
            { selector: selectExpenseCategories, value: rendered ?? [] },
            { selector: selectExpenseCategoriesLoading, value: false },
          ],
        }),
      ],
    });
    if (!rendered) {
      TestBed.overrideComponent(ExpenseCategoriesComponent, {
        set: { template: '', imports: [] },
      });
    }
    const fixture = TestBed.createComponent(ExpenseCategoriesComponent);
    const store = TestBed.inject(Store);
    const dispatch = spyOn(store, 'dispatch');
    return { component: fixture.componentInstance, dispatch, actions$, fixture };
  }

  it('crear envía la cuenta elegida', () => {
    const { component, dispatch } = setup();
    component.categoryForm.setValue({
      name: 'Servicios públicos',
      description: '',
      account_code: '513530',
    });
    component.onSubmit();
    expect(dispatch).toHaveBeenCalledWith(
      ExpensesActions.createExpenseCategory({
        category: { name: 'Servicios públicos', description: '', account_code: '513530' },
      }),
    );
  });

  it('crear sin cuenta envía null (usa el mapeo por defecto)', () => {
    const { component, dispatch } = setup();
    component.categoryForm.setValue({ name: 'Papelería', description: '', account_code: '' });
    component.onSubmit();
    const action = dispatch.calls.mostRecent().args[0] as any;
    expect(action.category.account_code).toBeNull();
  });

  const row = {
    id: 4,
    organization_id: 1,
    name: 'Arriendo',
    description: 'Local',
    account_code: '512005',
    is_active: true,
    created_at: new Date(),
    updated_at: new Date(),
  } as ExpenseCategory;

  it('editar carga la categoría y guarda con update', () => {
    const { component, dispatch } = setup();

    component.editCategory(row);
    expect(component.editingId()).toBe(4);
    expect(component.categoryForm.value).toEqual({
      name: 'Arriendo',
      description: 'Local',
      account_code: '512005',
    });

    component.categoryForm.patchValue({ account_code: null });
    component.onSubmit();
    expect(dispatch).toHaveBeenCalledWith(
      ExpensesActions.updateExpenseCategory({
        id: 4,
        category: { name: 'Arriendo', description: 'Local', account_code: null },
      }),
    );
    // Still editing until the backend confirms the save.
    expect(component.editingId()).toBe(4);
  });

  it('cuando el backend confirma la edición, el formulario vuelve a modo crear', () => {
    const { component, actions$ } = setup();
    component.editCategory(row);
    component.categoryForm.patchValue({ account_code: '513530' });
    component.onSubmit();

    actions$.next(
      ExpensesActions.updateExpenseCategorySuccess({
        category: { ...row, account_code: '513530' },
      }),
    );

    expect(component.editingId()).toBeNull();
    expect(component.categoryForm.value.account_code).toBeNull();
  });

  it('si el backend rechaza la edición, se conserva lo que escribió el usuario', () => {
    const { component, actions$ } = setup();
    component.editCategory(row);
    component.categoryForm.patchValue({ account_code: '590505' });
    component.onSubmit();

    actions$.next(
      ExpensesActions.updateExpenseCategoryFailure({ error: 'ACC_ENTITY_ACCOUNT_001' }),
    );

    expect(component.editingId()).toBe(4);
    expect(component.categoryForm.value.account_code).toBe('590505');
  });

  /**
   * r9 H8 — Como administrador, si borro la categoría que estoy editando, el
   * formulario vuelve a «Nueva categoría» en vez de intentar guardar una
   * categoría que ya no existe. Borrar otra no toca mi edición.
   */
  it('r9 H8: borrar la categoría en edición vuelve a modo crear', () => {
    const { component, actions$ } = setup();
    component.editCategory(row);
    actions$.next(ExpensesActions.deleteExpenseCategorySuccess({ id: 4 }));
    expect(component.editingId()).toBeNull();
    expect(component.categoryForm.value.name).toBe('');
  });

  it('r9 H8: borrar otra categoría conserva la edición en curso', () => {
    const { component, actions$ } = setup();
    component.editCategory(row);
    actions$.next(ExpensesActions.deleteExpenseCategorySuccess({ id: 9 }));
    expect(component.editingId()).toBe(4);
    expect(component.categoryForm.value.name).toBe('Arriendo');
  });

  it('L46: las categorías sin cuenta propia muestran la cuenta que usa el mapeo', () => {
    const { component } = setup();
    expect(component.defaultAccount()).toEqual({ code: '519595', name: 'Otros' });
  });

  it('L49: al editar, el formulario se lleva a la vista y recibe foco', () => {
    const { component } = setup();
    const focus = jasmine.createSpy('focus');
    const scrollIntoView = jasmine.createSpy('scrollIntoView');
    component.formCard = {
      nativeElement: { scrollIntoView, querySelector: () => ({ focus }) },
    } as unknown as ElementRef<HTMLElement>;
    component.editCategory(row);
    expect(scrollIntoView).toHaveBeenCalled();
    expect(focus).toHaveBeenCalled();
  });

  it('R4: con el mapeo bloqueado el selector no hereda cuenta y el formulario avisa', () => {
    const { component } = setup('missing');
    expect(component.defaultAccount()).toBeNull();
    expect(component.defaultAccountProblem()).toContain('La cuenta por defecto no sirve');
  });

  /** QUI-1246 — rojo real (color calculado), en tabla y en tarjeta, solo si la cuenta no sirve. */
  for (const [view, type] of [['tabla', TableComponent], ['tarjeta', ItemListComponent]] as const) {
    const list = [row, { ...row, id: 5, name: 'Papelería', account_code: null } as ExpenseCategory];
    const render = (status?: string) => {
      const { fixture } = setup(status, list);
      fixture.componentRef.setInput('isOpen', true);
      // El componente agrega la columna «Acciones» tras el primer pintado: la
      // verificación de desarrollo lo marca (NG0100) solo en esa primera vuelta.
      expect(() => fixture.detectChanges()).toThrowError(/NG0100/);
      return accountDisplayColors(fixture, By.directive(type));
    };
    const colorOf = (colors: Record<string, string>, start: string) =>
      colors[Object.keys(colors).find((k) => k.startsWith(start)) ?? ''];

    it(`QUI-1246: en la ${view}, rojo solo en la categoría que usa una cuenta por defecto que no sirve`, async () => {
      const colors = await render('inactive');
      expect(colorOf(colors, 'Por defecto: no sirve')).toBe(RED);
      expect(colorOf(colors, '512005')).toBeDefined();
      expect(colorOf(colors, '512005')).not.toBe(RED);
    });

    it(`QUI-1246: en la ${view}, con cuenta por defecto válida nada cambia de color`, async () => {
      const colors = await render('ok');
      expect(colorOf(colors, 'Por defecto: 519595')).toBeDefined();
      expect(colorOf(colors, 'Por defecto: 519595')).toBe(colorOf(colors, '512005'));
    });
  }
});
