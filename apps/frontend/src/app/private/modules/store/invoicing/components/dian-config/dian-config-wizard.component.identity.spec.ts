import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { provideRouter } from '@angular/router';
import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { of } from 'rxjs';

import { DianConfigWizardComponent } from './dian-config-wizard.component';
import { DianConfigApiService } from '../../../../../../shared/services/dian';
import { FiscalOperationsService } from '../../../../fiscal-operations/services/fiscal-operations.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';

const SOFTWARE_ID = '11111111-2222-4333-8444-555555555555';

/**
 * C7 (Parte C): NIT, DV y tipo de Config DIAN salen de la Identidad fiscal,
 * son de solo lectura y el payload de guardado manda los de la identidad.
 */
describe('DianConfigWizardComponent — identidad del emisor (C7)', () => {
  let createSpy: jasmine.Spy;

  function configure(fiscalData: Record<string, unknown> | null) {
    createSpy = jasmine
      .createSpy('createDianConfig')
      .and.returnValue(of({ data: { id: 1, name: 'Empresa' } }));
    TestBed.configureTestingModule({
      imports: [DianConfigWizardComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        {
          provide: DianConfigApiService,
          useValue: {
            createDianConfig: createSpy,
            updateDianConfig: jasmine.createSpy('updateDianConfig'),
            getResolutions: () => of({ data: [] }),
          },
        },
        {
          provide: FiscalOperationsService,
          useValue: {
            getFiscalDataSettings: () => of({ success: true, data: { fiscal_data: fiscalData } }),
          },
        },
        {
          provide: CurrencyFormatService,
          useValue: {
            currencySymbol: () => '$',
            currencyFormatStyle: () => 'comma_dot',
            currencyDecimals: () => 0,
            loadCurrency: () => undefined,
            format: (v: number) => String(v),
          },
        },
        {
          provide: ToastService,
          useValue: {
            success: jasmine.createSpy('success'),
            error: jasmine.createSpy('error'),
            warning: jasmine.createSpy('warning'),
          },
        },
      ],
    });
  }

  async function mount() {
    const fixture = TestBed.createComponent(DianConfigWizardComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture;
  }

  afterEach(() => TestBed.resetTestingModule());

  it('NIT, DV y tipo vienen de la identidad y no se pueden editar', async () => {
    configure({ nit: '900123456', nit_dv: '8', nit_type: 'NIT' });
    const fixture = await mount();
    const cmp = fixture.componentInstance;

    expect(cmp.credentialsForm.controls.nit.value).toBe('900123456');
    expect(cmp.credentialsForm.controls.nit_dv.value).toBe('8');
    expect(cmp.credentialsForm.controls.nit_type.value).toBe('NIT');
    expect(cmp.credentialsForm.controls.nit.disabled).toBe(true);
    expect(cmp.credentialsForm.controls.nit_dv.disabled).toBe(true);
    expect(cmp.credentialsForm.controls.nit_type.disabled).toBe(true);
  });

  it('muestra el enlace «Editar en Identidad fiscal» hacia /admin/fiscal/identity', async () => {
    configure({ nit: '900123456', nit_dv: '8' });
    const fixture = await mount();
    const link = (fixture.nativeElement as HTMLElement).querySelector(
      'a[href="/admin/fiscal/identity"]',
    );

    expect(link).not.toBeNull();
    expect(link!.textContent).toContain('Editar en Identidad fiscal');
  });

  it('el payload de guardado manda el NIT, DV y tipo de la identidad', async () => {
    configure({ nit: '900123456', nit_dv: '8', nit_type: 'NIT' });
    const fixture = await mount();
    const cmp = fixture.componentInstance;
    cmp.credentialsForm.patchValue({
      name: 'Empresa',
      software_id: SOFTWARE_ID,
      software_pin: '12345',
    });

    cmp.saveCredentials();

    expect(createSpy).toHaveBeenCalledTimes(1);
    const payload = createSpy.calls.mostRecent().args[0] as Record<string, unknown>;
    expect(payload['nit']).toBe('900123456');
    expect(payload['nit_dv']).toBe('8');
    expect(payload['nit_type']).toBe('NIT');
  });

  it('sin NIT en la identidad pide completarlo y no deja guardar', async () => {
    configure({ legal_name: 'Sin NIT' });
    const fixture = await mount();
    const cmp = fixture.componentInstance;
    const el = fixture.nativeElement as HTMLElement;
    cmp.credentialsForm.patchValue({
      name: 'Empresa',
      software_id: SOFTWARE_ID,
      software_pin: '12345',
    });
    fixture.detectChanges();

    expect(cmp.identityHasNit()).toBe(false);
    expect(el.textContent).toContain('Completa tu NIT en Identidad fiscal');
    expect(el.querySelector('a[href="/admin/fiscal/identity"]')).not.toBeNull();

    cmp.saveCredentials();
    expect(createSpy).not.toHaveBeenCalled();
  });
});
