import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideMockStore, MockStore } from '@ngrx/store/testing';
import { provideMockActions } from '@ngrx/effects/testing';
import { NEVER, of } from 'rxjs';
import {
  PayrollRunDetailComponent,
  PAYROLL_PLAN_NOTICE,
} from './payroll-run-detail.component';
import { PayrollService } from '../../../services/payroll.service';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { AccessGateService } from '../../../../../../../core/services/access-gate.service';
import { PayrollRun } from '../../../interfaces/payroll.interface';
import * as selectors from '../../../state/selectors/payroll.selectors';
import { payPayrollRun, sendPayrollRun } from '../../../state/actions/payroll.actions';

const LITERAL =
  'Si estás obligado a facturar electrónicamente, necesitas emitirlo con un plan que lo incluya o con tu proveedor actual';

const run = (status: PayrollRun['status']): PayrollRun =>
  ({
    id: 77,
    organization_id: 1,
    payroll_number: 'NOM-2026-0001',
    status,
    frequency: 'monthly',
    period_start: '2026-04-01T00:00:00.000Z',
    period_end: '2026-04-30T00:00:00.000Z',
    total_earnings: 1000,
    total_deductions: 100,
    total_employer_costs: 200,
    total_net_pay: 900,
    items: [],
    created_at: '',
    updated_at: '',
  }) as PayrollRun;

describe('PayrollRunDetailComponent · pago sin nómina electrónica (FQ3)', () => {
  let fixture: ComponentFixture<PayrollRunDetailComponent>;
  let store: MockStore;
  const emission = signal<boolean | null>(null);

  const setup = async (status: PayrollRun['status'], canEmit: boolean | null) => {
    emission.set(canEmit);
    fixture = TestBed.createComponent(PayrollRunDetailComponent);
    fixture.componentRef.setInput('isOpen', true);
    fixture.componentRef.setInput('payrollRun', run(status));
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [PayrollRunDetailComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideMockStore({
          selectors: [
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
        provideMockActions(() => NEVER),
        {
          provide: PayrollService,
          useValue: { getNovelties: () => of({ data: [] }) },
        },
        {
          provide: CurrencyFormatService,
          useValue: { format: (v: number) => `$${v}`, loadCurrency: () => undefined },
        },
        {
          provide: AccessGateService,
          useValue: {
            planSwitch: (key: string) =>
              key === 'electronic_emission_enabled' ? emission() : null,
          },
        },
      ],
    });
    store = TestBed.inject(MockStore);
    spyOn(store, 'dispatch');
  });

  it('exports the literal R10 line', () => {
    expect(PAYROLL_PLAN_NOTICE).toBe(LITERAL);
  });

  it('approved + plan without electronic payroll: «Marcar Pagada» is offered with the neutral line', async () => {
    await setup('approved', false);
    expect(text()).toContain('Marcar Pagada');
    expect(text()).toContain(LITERAL);
    expect(text()).not.toContain('Enviada');
  });

  it('approved + plan without electronic payroll: the main button pays, it does not send', async () => {
    await setup('approved', false);
    fixture.componentInstance.onNextStep();
    expect(store.dispatch).toHaveBeenCalledWith(payPayrollRun({ id: 77 }));
    expect(store.dispatch).not.toHaveBeenCalledWith(sendPayrollRun({ id: 77 }));
  });

  it('approved + transmitting plan: unchanged, the main button sends and no plan line shows', async () => {
    await setup('approved', true);
    expect(text()).not.toContain(LITERAL);
    expect(text()).toContain('Enviada');
    fixture.componentInstance.onNextStep();
    expect(store.dispatch).toHaveBeenCalledWith(sendPayrollRun({ id: 77 }));
  });

  it('plan not defined (null) never restricts', async () => {
    await setup('approved', null);
    expect(text()).not.toContain(LITERAL);
  });

  it('«Cancelar esta nomina» only appears in states that can be cancelled', async () => {
    await setup('sent', true);
    expect(text()).not.toContain('Cancelar esta nomina');
    await setup('approved', true);
    expect(text()).toContain('Cancelar esta nomina');
  });

  it('never prints the internal run id', async () => {
    await setup('approved', false);
    expect(text()).not.toMatch(/\b77\b/);
  });
});
