import {
  NO_ERRORS_SCHEMA,
  provideZonelessChangeDetection,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Observable, of, Subject, throwError } from 'rxjs';

import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { PayrollSettlement } from '../../../interfaces/payroll.interface';
import { PayrollService } from '../../../services/payroll.service';
import { SettlementDetailComponent } from './settlement-detail.component';

/** QUI-1126: qué puede hacer y qué lee quien revisa la liquidación. */
describe('SettlementDetailComponent', () => {
  const WARNING = 'Faltan nóminas del último año.';
  const detail = (calculation_version?: number) => ({
    calculation_version,
    warnings: [WARNING],
    steps: [
      {
        concept: 'severance',
        amount: 1_000_000,
        explanation: 'Base × 180 ÷ 360',
        legal_basis: 'CST art. 249',
      },
    ],
  });

  const setup = async (
    status: string,
    calculation_detail: unknown,
    response: Observable<unknown> = of({}),
    saved: Partial<PayrollSettlement> = {},
  ) => {
    const service = {
      approveSettlement: jasmine.createSpy('approve').and.returnValue(response),
      recalculateSettlement: jasmine
        .createSpy('recalculate')
        .and.returnValue(response),
    };
    const show = jasmine.createSpy('show');
    const warning = jasmine.createSpy('warning');
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: PayrollService, useValue: service },
        { provide: ToastService, useValue: { show, warning } },
        {
          provide: CurrencyFormatService,
          useValue: { format: (value: number) => `$${value}` },
        },
      ],
    });
    // Conserva la plantilla real; los hijos quedan como etiquetas sin lógica.
    TestBed.overrideComponent(SettlementDetailComponent, {
      set: { imports: [], schemas: [NO_ERRORS_SCHEMA] },
    });
    const fixture = TestBed.createComponent(SettlementDetailComponent);
    fixture.componentRef.setInput('settlement', {
      id: 9,
      status,
      settlement_number: 'LIQ-9',
      hire_date: '2024-01-01',
      termination_date: '2026-06-30',
      calculation_detail,
      ...saved,
    } as unknown as PayrollSettlement);
    await fixture.whenStable();
    const host: HTMLElement = fixture.nativeElement;
    const buttons = Array.from(host.querySelectorAll('[slot=footer] app-button'))
      .map((button) => button.textContent?.trim())
      .filter((label) => label !== 'Cerrar' && label !== 'PDF');
    const updated = jasmine.createSpy('updated');
    fixture.componentInstance.updated.subscribe(updated);
    return {
      component: fixture.componentInstance,
      text: host.textContent ?? '',
      buttons,
      service,
      show,
      warning,
      updated,
    };
  };

  it('calculada con la fórmula actual: deja aprobar y explica cada valor', async () => {
    const { buttons, text } = await setup('calculated', detail(2));
    expect(buttons).toEqual(['Recalcular', 'Aprobar']);
    expect(text).not.toContain('fórmula anterior');
    expect(text).toContain(WARNING);
    expect(text).toContain('pulsa «Recalcular»');
    expect(text).toContain('Base × 180 ÷ 360');
    expect(text).toContain('Norma: CST art. 249');
  });

  const previous: [string, unknown][] = [
    ['sin versión guardada', detail()],
    ['sin detalle guardado', null],
  ];
  for (const [name, saved] of previous) {
    it(`calculada ${name}: solo deja recalcular y dice por qué`, async () => {
      const { buttons, text } = await setup('calculated', saved);
      expect(buttons).toEqual(['Recalcular']);
      expect(text).toContain('se calculó con la fórmula anterior');
    });
  }

  it('aprobada con la fórmula anterior: se puede pagar y no pide recalcular', async () => {
    const { buttons, text } = await setup('approved', detail());
    expect(buttons).toEqual(['Pagar']);
    expect(text).not.toContain('fórmula anterior');
    expect(text).toContain(WARNING);
    expect(text).not.toContain('pulsa «Recalcular»');
  });

  it('aprobar: bloquea mientras envía y luego avisa a la página', async () => {
    const response = new Subject<unknown>();
    const { component, service, updated } = await setup(
      'calculated',
      detail(2),
      response,
    );
    const expense = { expense_month: 'termination', expense_date: '2026-06-30' } as const;
    component.choosingExpense.set(true);
    component.onApprove(expense);
    expect(service.approveSettlement).toHaveBeenCalledOnceWith(9, expense);
    expect(component.actionLoading()).toBeTrue();
    expect(updated).not.toHaveBeenCalled();
    response.next({});
    expect(component.actionLoading()).toBeFalse();
    expect(component.choosingExpense()).toBeFalse();
    expect(updated).toHaveBeenCalledTimes(1);
  });

  it('QUI-1419 · aprobar con el mes del retiro cerrado: muestra que el asiento quedó pendiente', async () => {
    const notice = 'La liquidación quedó aprobada, pero noviembre de 2026 está cerrado en Contabilidad.';
    const { component, warning, updated } = await setup(
      'calculated',
      detail(2),
      of({ data: { accounting_warnings: [notice] } }),
    );
    component.onApprove();
    expect(warning).toHaveBeenCalledOnceWith(notice, 'Revisa la contabilidad', 12000);
    expect(updated).toHaveBeenCalledTimes(1);
  });

  it('QUI-1454 · aprobada con mes elegido: muestra la fecha del gasto y quién la eligió', async () => {
    const { text } = await setup('approved', detail(2), of({}), {
      expense_month: 'termination',
      expense_date: '2026-06-30T00:00:00.000Z',
      approved_by_user: { first_name: 'Laura', last_name: 'Prueba' },
    });
    expect(text).toContain('En el mes del retiro: 30 de junio de 2026');
    expect(text).toContain('Lo eligió Laura Prueba al aprobar.');
  });

  it('QUI-1454 · aprobada sin elección: no inventa un mes del gasto', async () => {
    const { text } = await setup('approved', detail(2));
    expect(text).not.toContain('Mes del gasto');
  });

  it('recalcular con error: muestra el motivo del servidor y desbloquea', async () => {
    const message =
      'La fecha de terminación no puede ser anterior a la fecha de ingreso del empleado.';
    const { component, show, updated } = await setup(
      'calculated',
      detail(2),
      throwError(() => ({ error: { error_code: 'X', message } })),
    );
    component.onRecalculate();
    expect(show.calls.mostRecent().args[0].description).toBe(message);
    expect(component.actionLoading()).toBeFalse();
    expect(updated).not.toHaveBeenCalled();
  });
});
