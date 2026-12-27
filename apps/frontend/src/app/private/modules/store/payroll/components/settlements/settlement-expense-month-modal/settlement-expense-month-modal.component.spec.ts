import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { AccountingService } from '../../../../accounting/services/accounting.service';
import {
  PayrollSettlement,
  SettlementExpenseDateOptions,
} from '../../../interfaces/payroll.interface';
import { PayrollService } from '../../../services/payroll.service';
import { SettlementExpenseMonthModalComponent } from './settlement-expense-month-modal.component';

/** QUI-1454: retiro el 28 de noviembre, aprobación el 5 de diciembre. */
describe('SettlementExpenseMonthModalComponent', () => {
  const NOVEMBER = { id: 11, name: '2026-11', start_date: '2026-11-01', end_date: '2026-11-30' };
  const base: SettlementExpenseDateOptions = {
    termination_date: '2026-11-28',
    termination_available: true,
    today: '2026-12-05',
    closed_months: [],
    locked_years: [],
  };

  const setup = async (options: Partial<SettlementExpenseDateOptions> = {}, owner = true) => {
    const load = jasmine
      .createSpy('getSettlementExpenseDateOptions')
      .and.returnValue(of({ data: { ...base, ...options } }));
    const reopen = jasmine.createSpy('reopenFiscalPeriod').and.returnValue(of({}));
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: PayrollService, useValue: { getSettlementExpenseDateOptions: load } },
        { provide: AccountingService, useValue: { reopenFiscalPeriod: reopen } },
        { provide: AuthFacade, useValue: { isOwner: () => owner, userRoles: () => [] } },
        { provide: ToastService, useValue: { success: jasmine.createSpy('success') } },
      ],
    });
    // Conserva la plantilla real; los hijos quedan como etiquetas sin lógica.
    TestBed.overrideComponent(SettlementExpenseMonthModalComponent, {
      set: { imports: [], schemas: [NO_ERRORS_SCHEMA] },
    });
    const fixture = TestBed.createComponent(SettlementExpenseMonthModalComponent);
    fixture.componentRef.setInput('settlement', { id: 9 } as PayrollSettlement);
    fixture.componentRef.setInput('isOpen', true);
    await fixture.whenStable();
    const component = fixture.componentInstance;
    const confirmed = jasmine.createSpy('confirmed');
    component.confirmed.subscribe(confirmed);
    const text = async () => {
      await fixture.whenStable();
      return (fixture.nativeElement as HTMLElement).textContent ?? '';
    };
    return { fixture, component, confirmed, load, reopen, text };
  };

  it('sugiere el mes del retiro y muestra la fecha exacta antes de aprobar', async () => {
    const { component, confirmed, text } = await setup();
    const shown = await text();
    expect(shown).toContain('¿En qué mes queda el gasto?');
    expect(shown).toContain('En el mes del retiro (sugerido)');
    expect(shown).toContain('El gasto quedará el 28 de noviembre de 2026');
    expect(shown).toContain('el pago queda el día en que la pagues');
    component.confirm();
    expect(confirmed).toHaveBeenCalledOnceWith({
      expense_month: 'termination',
      expense_date: '2026-11-28',
    });
  });

  it('si el detalle termina de cargar con la ventana abierta, conserva lo elegido', async () => {
    const { fixture, component, load } = await setup();
    component.selected.set('approval');
    fixture.componentRef.setInput('settlement', { id: 9, notes: 'x' } as PayrollSettlement);
    await fixture.whenStable();
    expect(component.selected()).toBe('approval');
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('en otra fecha: solo deja elegir entre el retiro y hoy', async () => {
    const { component, confirmed, text } = await setup();
    component.selected.set('custom');
    expect(component.canConfirm()).toBeFalse();
    for (const day of ['2026-11-27', '2026-12-06']) {
      component.customDate.set(day);
      expect(component.canConfirm()).toBeFalse();
    }
    expect(await text()).toContain('Elige una fecha entre el 28 de noviembre de 2026');
    component.customDate.set('2026-12-01');
    component.confirm();
    expect(confirmed).toHaveBeenCalledOnceWith({
      expense_month: 'custom',
      expense_date: '2026-12-01',
    });
  });

  it('con el mes cerrado: avisa, no aprueba y se puede elegir otro mes', async () => {
    const { component, confirmed, text } = await setup({ closed_months: [NOVEMBER] }, false);
    const shown = await text();
    expect(shown).toContain('pide al dueño o a un administrador que lo reabra');
    expect(shown).not.toContain('Reabrir mes');
    component.confirm();
    expect(confirmed).not.toHaveBeenCalled();
    component.selected.set('approval');
    component.confirm();
    expect(confirmed).toHaveBeenCalledOnceWith({
      expense_month: 'approval',
      expense_date: '2026-12-05',
    });
  });

  it('con permiso reabre el mes con su motivo y conserva lo elegido', async () => {
    const { component, reopen, load, text } = await setup({ closed_months: [NOVEMBER] });
    component.selected.set('custom');
    component.customDate.set('2026-11-29');
    expect(await text()).toContain('Reabrir mes');
    component.openReopen();
    load.and.returnValue(of({ data: base }));
    component.reopen('Falta la liquidación de un retiro');
    expect(reopen).toHaveBeenCalledOnceWith(11, 'Falta la liquidación de un retiro');
    expect(component.reopenOpen()).toBeFalse();
    expect(component.selected()).toBe('custom');
    expect(component.canConfirm()).toBeTrue();
  });

  it('con el año cerrado no ofrece reabrir', async () => {
    const { component, text } = await setup({ closed_months: [NOVEMBER], locked_years: [2026] });
    expect(await text()).not.toContain('Reabrir mes');
    expect(component.closedHelp()).toContain('no se puede reabrir');
    expect(component.canConfirm()).toBeFalse();
  });

  it('con un retiro que no ha llegado solo queda el mes en que se aprueba', async () => {
    const { component } = await setup({
      termination_date: '2026-12-15',
      termination_available: false,
    });
    expect(component.choices().map((choice) => choice.value)).toEqual(['approval']);
    expect(component.expenseDate()).toBe('2026-12-05');
  });

  it('si no carga lo dice, y cada apertura vuelve a sugerir', async () => {
    const { fixture, component, load, text } = await setup();
    component.selected.set('approval');
    fixture.componentRef.setInput('isOpen', false);
    await fixture.whenStable();
    fixture.componentRef.setInput('isOpen', true);
    await fixture.whenStable();
    expect(component.selected()).toBe('termination');

    load.and.returnValue(throwError(() => ({ status: 500, error: {} })));
    component.load();
    expect(component.canConfirm()).toBeFalse();
    expect(await text()).toContain('Reintentar');
  });
});
