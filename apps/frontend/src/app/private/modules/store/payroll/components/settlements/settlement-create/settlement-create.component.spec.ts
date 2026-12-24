import {
  NO_ERRORS_SCHEMA,
  provideZonelessChangeDetection,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { PayrollService } from '../../../services/payroll.service';
import { SettlementCreateComponent } from './settlement-create.component';

/**
 * QUI-1126: vacío = «restar los días registrados en la nómina»; 0 = «no ha
 * disfrutado ninguno». Confundirlos cambia el dinero de las vacaciones.
 */
describe('SettlementCreateComponent · días de vacaciones ya disfrutados', () => {
  const submitWith = (typed: unknown) => {
    const createSettlement = jasmine
      .createSpy('createSettlement')
      .and.returnValue(of({}));
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: PayrollService,
          useValue: { getEmployees: () => of({ data: [] }), createSettlement },
        },
        { provide: ToastService, useValue: { show: () => undefined } },
      ],
    });
    TestBed.overrideComponent(SettlementCreateComponent, {
      set: { imports: [], template: '', schemas: [NO_ERRORS_SCHEMA] },
    });
    const component = TestBed.createComponent(
      SettlementCreateComponent,
    ).componentInstance;
    component.form.patchValue({
      employee_id: 7,
      termination_date: '2026-06-30',
      termination_reason: 'voluntary_resignation',
    });
    // El input numérico entrega texto, aunque el control se declare numérico.
    component.form.controls.vacation_days_taken.setValue(
      typed as number | null,
    );
    component.onSubmit();
    return createSettlement;
  };

  const cases: [string, unknown, number | undefined][] = [
    ['sin tocar', null, undefined],
    ['escrito y borrado', '', undefined],
    ['0', '0', 0],
    ['10', '10', 10],
  ];
  for (const [name, typed, expected] of cases) {
    it(`${name}: envía ${expected ?? 'el campo sin dato'}`, () => {
      const createSettlement = submitWith(typed);
      expect(createSettlement).toHaveBeenCalledTimes(1);
      expect(
        createSettlement.calls.mostRecent().args[0].vacation_days_taken,
      ).toBe(expected);
    });
  }

  it('un número negativo no se envía', () => {
    expect(submitWith('-1')).not.toHaveBeenCalled();
  });
});

/** QUI-1126 (r8): días negativos y el motivo que devuelve el servidor. */
describe('SettlementCreateComponent · datos inválidos', () => {
  const setup = (response = of({})) => {
    const createSettlement = jasmine
      .createSpy('createSettlement')
      .and.returnValue(response);
    const show = jasmine.createSpy('show');
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: PayrollService,
          useValue: { getEmployees: () => of({ data: [] }), createSettlement },
        },
        { provide: ToastService, useValue: { show } },
      ],
    });
    TestBed.overrideComponent(SettlementCreateComponent, {
      set: { imports: [], template: '', schemas: [NO_ERRORS_SCHEMA] },
    });
    const component = TestBed.createComponent(
      SettlementCreateComponent,
    ).componentInstance;
    component.form.patchValue({
      employee_id: 7,
      termination_date: '2026-06-01',
      termination_reason: 'voluntary_resignation',
    });
    return { component, createSettlement, show };
  };

  it('días de salario pendiente: rechaza negativos y acepta cero', () => {
    const { component, createSettlement } = setup();
    const days = component.form.controls.pending_salary_days;
    days.setValue(-1);
    component.onSubmit();
    expect(component.formValid()).toBeFalse();
    expect(createSettlement).not.toHaveBeenCalled();
    days.setValue(0);
    component.onSubmit();
    expect(createSettlement).toHaveBeenCalledTimes(1);
  });

  const shown = (message: string) => {
    const { component, show } = setup(
      throwError(() => ({ error: { error_code: 'X', message } })),
    );
    component.onSubmit();
    return show.calls.mostRecent().args[0].description;
  };

  it('muestra el motivo en español del servidor', () => {
    const reason =
      'La fecha de terminación no puede ser anterior a la fecha de ingreso del empleado.';
    expect(shown(reason)).toBe(reason);
  });

  it('un mensaje técnico en inglés conserva el texto anterior', () => {
    expect(shown('Active settlement already exists for this employee')).toBe(
      'Error al crear la liquidación',
    );
  });
});
