import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Store } from '@ngrx/store';
import { provideMockStore } from '@ngrx/store/testing';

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
  function setup() {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideMockStore({
          selectors: [
            { selector: selectExpenseCategories, value: [] },
            { selector: selectExpenseCategoriesLoading, value: false },
          ],
        }),
      ],
    });
    TestBed.overrideComponent(ExpenseCategoriesComponent, {
      set: { template: '', imports: [] },
    });
    const fixture = TestBed.createComponent(ExpenseCategoriesComponent);
    const store = TestBed.inject(Store);
    const dispatch = spyOn(store, 'dispatch');
    return { component: fixture.componentInstance, dispatch };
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

  it('editar carga la categoría, guarda con update y deja el formulario en modo crear', () => {
    const { component, dispatch } = setup();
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
    expect(component.editingId()).toBeNull();
  });
});
