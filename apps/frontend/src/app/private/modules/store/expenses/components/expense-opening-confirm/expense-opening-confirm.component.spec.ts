import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Action, Store, provideStore } from '@ngrx/store';

import * as ExpensesActions from '../../state/actions/expenses.actions';
import { expensesReducer } from '../../state/reducers/expenses.reducer';
import { ExpenseOpeningConfirmComponent } from './expense-opening-confirm.component';

/** Como administrador, al aprobar un gasto de antes de mis saldos iniciales quiero decidir qué hacer con él. */
describe('ExpenseOpeningConfirmComponent (u5-41)', () => {
  let fixture: ComponentFixture<ExpenseOpeningConfirmComponent>;
  let store: Store;
  let seen: Action[];

  beforeEach(async () => {
    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection(), provideStore({ expenses: expensesReducer })],
    });
    store = TestBed.inject(Store);
    fixture = TestBed.createComponent(ExpenseOpeningConfirmComponent);
    await fixture.whenStable();
    store.dispatch(ExpensesActions.approveExpenseAsksOpening({ id: 9, opening_cutoff: '2026-12-31' }));
    await fixture.whenStable();
    seen = [];
    spyOn(store, 'dispatch').and.callFake(((action: Action) => seen.push(action)) as any);
  });

  const text = (): string => fixture.nativeElement.textContent;
  const press = (label: string): void =>
    (Array.from(fixture.nativeElement.querySelectorAll('button')) as HTMLButtonElement[])
      .find((button) => button.textContent!.trim() === label)!
      .click();

  it('dice el corte y ofrece las dos salidas', () => {
    expect(text()).toContain(
      'Este gasto es anterior a tus saldos iniciales (corte 31/12/2026). Si ya está incluido, anúlalo. Si no, continúa.',
    );
  });

  it('«Continuar» aprueba con el corte que la persona vio', () => {
    press('Continuar y aprobar');
    expect(seen).toEqual([ExpensesActions.approveExpense({ id: 9, opening_cutoff: '2026-12-31' })]);
  });

  it('«Anular» lo cancela', () => {
    press('Anular el gasto');
    expect(seen).toEqual([ExpensesActions.cancelExpense({ id: 9 })]);
  });

  it('cerrarlo no aprueba ni anula', async () => {
    fixture.componentInstance.dismiss();
    expect(seen).toEqual([ExpensesActions.dismissOpeningQuestion()]);
    (store.dispatch as jasmine.Spy).and.callThrough();
    store.dispatch(ExpensesActions.dismissOpeningQuestion());
    await fixture.whenStable();
    expect(text()).not.toContain('saldos iniciales');
  });
});
