import { Component, input, model, provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { ActivatedRoute, convertToParamMap } from '@angular/router';
import { Action } from '@ngrx/store';
import { provideMockStore, MockStore } from '@ngrx/store/testing';
import { provideMockActions } from '@ngrx/effects/testing';
import { BehaviorSubject, NEVER, Subject, of } from 'rxjs';
import { PayrollRunsPageComponent } from './payroll-runs-page.component';
import { PayrollRunDetailComponent } from '../components/payroll-runs/payroll-run-detail/payroll-run-detail.component';
import { PayrollRun } from '../interfaces/payroll.interface';
import { PayrollService } from '../services/payroll.service';
import * as selectors from '../state/selectors/payroll.selectors';
import { loadPayrollRun, loadPayrollRunFailure } from '../state/actions/payroll.actions';
import { AccessGateService } from '../../../../../core/services/access-gate.service';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { DialogService } from '../../../../../shared/components/dialog/dialog.service';

describe('PayrollRunsPageComponent deep link (?run=)', () => {
  const setup = (run: string | null) => {
    const params = new BehaviorSubject(convertToParamMap(run ? { run } : {}));
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideMockStore({
          selectors: [
            { selector: selectors.selectPayrollRuns, value: [] },
            { selector: selectors.selectPayrollRunsLoading, value: false },
            { selector: selectors.selectCurrentPayrollRun, value: null },
          ],
        }),
        provideMockActions(() => NEVER),
        { provide: ActivatedRoute, useValue: { queryParamMap: params } },
        { provide: CurrencyFormatService, useValue: { loadCurrency: () => undefined, format: (v: number) => `${v}` } },
      ],
    });
    const store = TestBed.inject(MockStore);
    spyOn(store, 'dispatch');
    const component = TestBed.runInInjectionContext(() => new PayrollRunsPageComponent());
    return { store, component };
  };

  it('opens the detail of the run named in the query string', () => {
    const { store, component } = setup('42');
    expect(store.dispatch).toHaveBeenCalledWith(loadPayrollRun({ id: 42 }));
    expect(component.isPayrollRunDetailModalOpen()).toBeTrue();
  });

  it('without the param (or with a bad one) no detail opens', () => {
    const { store, component } = setup('abc');
    expect(store.dispatch).not.toHaveBeenCalledWith(jasmine.objectContaining({ type: loadPayrollRun.type }));
    expect(component.isPayrollRunDetailModalOpen()).toBeFalse();
  });
});

@Component({ selector: 'vendix-payroll-stats', standalone: true, template: '' })
class StatsStub {
  readonly view = input<string>('');
}
@Component({ selector: 'app-payroll-run-list', standalone: true, template: '' })
class ListStub {
  readonly payrollRuns = input<PayrollRun[]>([]);
  readonly loading = input(false);
}
@Component({ selector: 'vendix-payroll-run-create', standalone: true, template: '' })
class CreateStub {
  readonly isOpen = model(false);
}

/** QUI-1417 ($16): the page without zones repaints only through signals. */
describe('PayrollRunsPageComponent · abrir, cerrar y volver a abrir', () => {
  let fixture: ComponentFixture<PayrollRunsPageComponent>;
  let store: MockStore;
  let actions: Subject<Action>;

  /** Row of the list: no employees and no `can_transmit`. */
  const row = (id: number, status: PayrollRun['status']): PayrollRun =>
    ({
      id,
      organization_id: 1,
      payroll_number: `NOM-2026-000${id}`,
      status,
      frequency: 'monthly',
      period_start: '2026-04-01T00:00:00.000Z',
      period_end: '2026-04-30T00:00:00.000Z',
      total_earnings: 1000,
      total_deductions: 100,
      total_employer_costs: 200,
      total_net_pay: 900,
      created_at: '',
      updated_at: '',
    }) as PayrollRun;
  const detail = (id: number, status: PayrollRun['status'], can_transmit = false): PayrollRun =>
    ({
      ...row(id, status),
      can_transmit,
      items: [
        {
          id: id * 10,
          payroll_run_id: id,
          employee_id: id,
          employee: { first_name: 'Empleada', last_name: `De la ${id}` },
          base_salary: 1000,
          worked_days: 30,
          total_earnings: 1000,
          total_deductions: 100,
          total_employer_costs: 200,
          net_pay: 900,
        },
      ],
    }) as unknown as PayrollRun;

  // No detectChanges: it would repaint what the app itself never repaints.
  const settle = async () => {
    await fixture.whenStable();
    await new Promise((resolve) => setTimeout(resolve));
    await fixture.whenStable();
  };
  const open = async (value: PayrollRun) => {
    fixture.componentInstance.viewPayrollRun(value);
    await settle();
  };
  const answer = async (value: PayrollRun) => {
    store.overrideSelector(selectors.selectCurrentPayrollRun, value);
    store.refreshState();
    await settle();
  };
  const close = async () => {
    fixture.componentInstance.isPayrollRunDetailModalOpen.set(false);
    await settle();
  };
  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';

  beforeEach(async () => {
    actions = new Subject<Action>();
    TestBed.configureTestingModule({
      imports: [PayrollRunsPageComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideMockStore({
          selectors: [
            { selector: selectors.selectPayrollRuns, value: [] },
            { selector: selectors.selectPayrollRunsLoading, value: false },
            { selector: selectors.selectCurrentPayrollRun, value: null },
            { selector: selectors.selectDianStatusByRun, value: {} },
            { selector: selectors.selectDianLoading, value: false },
            { selector: selectors.selectAvailableBanks, value: [] },
            { selector: selectors.selectAvailableBanksLoading, value: false },
            { selector: selectors.selectBankValidationResult, value: null },
            { selector: selectors.selectBankValidationLoading, value: false },
            { selector: selectors.selectBankExportResult, value: null },
            { selector: selectors.selectBankExportLoading, value: false },
          ],
        }),
        provideMockActions(() => actions),
        { provide: ActivatedRoute, useValue: { queryParamMap: of(convertToParamMap({})) } },
        { provide: PayrollService, useValue: { getNovelties: () => of({ data: [] }) } },
        { provide: DialogService, useValue: {} },
        { provide: AccessGateService, useValue: { planSwitch: () => true } },
        { provide: CurrencyFormatService, useValue: { loadCurrency: () => undefined, format: (v: number) => `$${v}` } },
      ],
    });
    TestBed.overrideComponent(PayrollRunsPageComponent, {
      set: { imports: [StatsStub, ListStub, CreateStub, PayrollRunDetailComponent] },
    });
    store = TestBed.inject(MockStore);
    spyOn(store, 'dispatch');
    fixture = TestBed.createComponent(PayrollRunsPageComponent);
    await settle();
  });

  it('aprobada: al volver a abrirla, y al abrir otra, salen sus empleados y «Marcar Pagada»', async () => {
    for (const id of [1, 1, 2, 1]) {
      await open(row(id, 'approved'));
      expect(text()).toContain('Cargando nómina');
      expect(text()).not.toContain('Marcar Pagada');

      await answer(detail(id, 'approved'));
      expect(text()).toContain(`De la ${id}`);
      expect(text()).toContain('1 empleados');
      expect(text()).toContain('Marcar Pagada');
      expect(text()).not.toContain('Enviada');
      expect(text()).not.toContain('Enviar');
      await close();
    }
  });

  it('borrador, pagada y enviada: cada una con sus acciones al volver a abrir', async () => {
    await open(row(1, 'draft'));
    await answer(detail(1, 'draft'));
    expect(text()).toContain('Calcular Nómina');
    await close();

    await open(row(2, 'paid'));
    await answer(detail(2, 'paid'));
    expect(text()).toContain('De la 2');
    expect(text()).not.toContain('Marcar Pagada');
    await close();

    await open(row(3, 'sent'));
    await answer(detail(3, 'sent', true));
    expect(text()).toContain('Enviada');
    expect(text()).toContain('Marcar Pagada');
    await close();

    await open(row(1, 'draft'));
    await answer(detail(1, 'draft'));
    expect(text()).toContain('Calcular Nómina');
  });

  it('una respuesta que llega tarde no reemplaza a la nómina que ya se abrió', async () => {
    await open(row(1, 'approved'));
    await close();
    await open(row(2, 'approved'));

    await answer(detail(1, 'approved'));
    actions.next(loadPayrollRunFailure({ error: 'red', id: 1 }));
    await settle();
    expect(text()).not.toContain('De la 1');
    expect(text()).toContain('Cargando nómina');

    await answer(detail(2, 'approved'));
    expect(text()).toContain('De la 2');
    expect(text()).toContain('Marcar Pagada');
  });

  it('si el detalle falla lo dice, y «Reintentar» lo vuelve a pedir', async () => {
    await open(row(1, 'approved'));
    actions.next(loadPayrollRunFailure({ error: 'red', id: 1 }));
    await settle();
    expect(text()).toContain('No se pudo cargar el detalle');

    (store.dispatch as jasmine.Spy).calls.reset();
    fixture.componentInstance.loadOpenRun();
    await settle();
    expect(store.dispatch).toHaveBeenCalledWith(loadPayrollRun({ id: 1 }));
    expect(text()).toContain('Cargando nómina');
  });
});
