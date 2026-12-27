import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import {
  ALL_DIAN_CAPABILITIES,
  DIAN_API_CONTEXT,
  DianConfigApiService,
  type DianEnablementInheritance,
  type PayrollTestSetView,
} from '../../../services/dian';
import { CurrencyFormatService } from '../../../pipes/currency/currency.pipe';
import { ToastService } from '../../toast/toast.service';
import { DianPayrollEnablementComponent } from './dian-payroll-enablement.component';

const CONFIG = {
  id: 9,
  store_id: 3,
  configuration_type: 'payroll',
  nit: '900123456',
  software_id: 'sw-1',
  test_set_id: 'set-1',
};

function view(over: Partial<PayrollTestSetView> = {}): PayrollTestSetView {
  return {
    dian_configuration_id: 9,
    environment: 'test',
    enablement_status: 'testing',
    requirements: [],
    defaults: {
      required_payrolls: 4,
      required_adjustments: 4,
      payroll_prefix: 'NEP',
      adjustment_prefix: 'NAP',
      start_number: 1,
    },
    running: false,
    run: null,
    activation: { passed: false, enabled: false, missing: [], confirmed_by_person: false, inherited_by_others: false },
    ...over,
  };
}

const RUN: NonNullable<PayrollTestSetView['run']> = {
  outdated: false,
  required_payrolls: 3,
  required_adjustments: 2,
  payroll_prefix: 'NEP',
  adjustment_prefix: 'NAP',
  next_number: 5,
  accepted_payrolls: 2,
  accepted_adjustments: 0,
  rejected: 1,
  pending: 0,
  waiting: false,
  set_verdict: null,
  awaiting_portal: false,
  stop_reason: 'La DIAN rechazó documentos.',
  executed_at: null,
  checked_at: null,
  documents: [
    {
      number: 'NEP4',
      kind: 'payroll',
      adjustment: null,
      predecessor: null,
      status: 'rejected',
      sent_at: null,
      messages: ['Regla NIE010: el valor no corresponde'],
    },
  ],
};

describe('DianPayrollEnablementComponent', () => {
  let api: jasmine.SpyObj<DianConfigApiService>;
  let fixture: ComponentFixture<DianPayrollEnablementComponent>;

  async function mount(configs: unknown[], data: PayrollTestSetView): Promise<void> {
    api = jasmine.createSpyObj<DianConfigApiService>(
      'DianConfigApiService',
      [
        'getDianConfigs',
        'getPayrollTestSet',
        'sendPayrollTestSet',
        'confirmPayrollTestSet',
        'createPayrollDianConfig',
        'capabilities',
        'getEnablementInheritance',
      ],
      { issuerManaged: false },
    );
    api.capabilities.and.returnValue(ALL_DIAN_CAPABILITIES);
    api.getDianConfigs.and.returnValue(of({ data: configs }));
    api.getPayrollTestSet.and.returnValue(of({ success: true, data }));
    api.sendPayrollTestSet.and.returnValue(of({ success: true, data }));
    api.confirmPayrollTestSet.and.returnValue(of({ success: true, data }));
    api.getEnablementInheritance.and.returnValue(
      of({ success: true, data: { available: false } as DianEnablementInheritance }),
    );
    api.createPayrollDianConfig.and.returnValue(of({}));
    TestBed.configureTestingModule({
      imports: [DianPayrollEnablementComponent],
      providers: [
        { provide: DianConfigApiService, useValue: api },
        {
          provide: ToastService,
          useValue: jasmine.createSpyObj<ToastService>('ToastService', ['success', 'error']),
        },
        {
          provide: CurrencyFormatService,
          useValue: {
            currencySymbol: () => '$',
            currencyFormatStyle: () => 'comma_dot',
            currencyDecimals: () => 0,
            loadCurrency: () => undefined,
            format: (value: number) => String(value),
          },
        },
        {
          provide: DIAN_API_CONTEXT,
          useValue: {
            basePath: () => 'store/invoicing',
            capabilities: () => ALL_DIAN_CAPABILITIES,
          },
        },
      ],
    });
    fixture = TestBed.createComponent(DianPayrollEnablementComponent);
    await settle();
  }

  async function settle(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  const el = () => fixture.nativeElement as HTMLElement;
  const text = () => el().textContent ?? '';
  const submit = async (selector: string) => {
    el().querySelector(selector)!.dispatchEvent(new Event('submit'));
    await settle();
  };

  it('sends the quantities of the portal only after confirming', async () => {
    await mount([CONFIG], view());
    await submit('[data-testid="payroll-test-set"] form');
    expect(api.sendPayrollTestSet).not.toHaveBeenCalled();

    (fixture.componentInstance as unknown as { send: () => void }).send();
    expect(api.sendPayrollTestSet).toHaveBeenCalledOnceWith(9, {
      required_payrolls: 4,
      required_adjustments: 4,
      payroll_prefix: 'NEP',
      adjustment_prefix: 'NAP',
      start_number: 1,
    });
  });

  it('does not offer sending while data is missing', async () => {
    await mount(
      [CONFIG],
      view({ requirements: [{ key: 'pin', label: 'PIN del software' }] }),
    );
    expect(text()).toContain('PIN del software');
    expect(el().querySelector('[data-testid="payroll-test-set"] form')).toBeNull();
  });

  it('shows how many were accepted and why one was rejected', async () => {
    await mount([CONFIG], view({ run: RUN }));
    const counts = el().querySelector('[data-testid="payroll-test-counts"]')!;
    expect(counts.textContent).toContain('2 de 3');
    expect(counts.textContent).toContain('0 de 2');
    expect(text()).toContain('Regla NIE010');
    expect(text()).toContain('Enviar lo que falta');
  });

  it('once approved it offers activation and no more tests', async () => {
    await mount(
      [CONFIG],
      view({ run: RUN, activation: { passed: true, enabled: false, missing: [], confirmed_by_person: false, inherited_by_others: false } }),
    );
    expect(text()).toContain('Activar nómina electrónica');
    expect(el().querySelector('[data-testid="payroll-test-set"] form')).toBeNull();
  });

  it('with everything accepted it asks what the portal says before activating', async () => {
    await mount([CONFIG], view({ run: { ...RUN, awaiting_portal: true } }));
    el().querySelector<HTMLElement>('[data-testid="payroll-confirm-portal"] button')!.click();
    await settle();
    expect(api.confirmPayrollTestSet).not.toHaveBeenCalled();
    expect(text()).toContain('Confirma solo si en el portal');

    (fixture.componentInstance as unknown as { runConfirmed: (a: string) => void })
      .runConfirmed('portal');
    expect(api.confirmPayrollTestSet).toHaveBeenCalledOnceWith(9);
  });

  it('warns before reopening when another configuration inherited the enablement', async () => {
    const activation = { passed: true, enabled: true, missing: [], confirmed_by_person: true };
    const open = async (inherited_by_others: boolean) => {
      await mount([CONFIG], view({ run: RUN, activation: { ...activation, inherited_by_others } }));
      el().querySelector<HTMLElement>('[data-testid="payroll-reopen"] button')!.click();
      await settle();
    };
    await open(true);
    expect(text()).toContain('heredó esta habilitación y seguirá activa');
    TestBed.resetTestingModule();
    await open(false);
    expect(text()).toContain('La nómina electrónica se desactiva');
    expect(text()).not.toContain('heredó esta habilitación');
  });

  it('offers inheriting the enablement only when its host allows it', async () => {
    await mount([CONFIG], view());
    const panel = () => el().querySelector('app-dian-enablement-inheritance-panel');
    expect(panel()).not.toBeNull();
    fixture.componentRef.setInput('offersInheritance', false);
    await settle();
    expect(panel()).toBeNull();
  });

  it('creates the payroll configuration with the NIT already registered', async () => {
    await mount([{ ...CONFIG, id: 1, configuration_type: 'invoicing' }], view());
    expect(api.getPayrollTestSet).not.toHaveBeenCalled();
    await submit('[data-testid="payroll-dian-data"]');
    expect(api.createPayrollDianConfig).toHaveBeenCalledOnceWith('900123456', {
      software_id: '',
      test_set_id: '',
    });
  });
});
