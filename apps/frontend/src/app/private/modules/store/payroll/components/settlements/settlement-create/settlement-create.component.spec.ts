import {
  NO_ERRORS_SCHEMA,
  provideZonelessChangeDetection,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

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
