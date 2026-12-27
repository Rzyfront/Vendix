import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { HttpErrorResponse, provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';

import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { DianConfigApiService } from '../../../../../../shared/services/dian';
import { FiscalOperationsService } from '../../../../fiscal-operations/services/fiscal-operations.service';
import { DianConfigWizardComponent } from './dian-config-wizard.component';

/** QUI-1428: heredar la habilitación desde «Ajustar» en documento soporte y nómina. */
describe('DianConfigWizardComponent — heredar habilitación', () => {
  let api: Record<string, jasmine.Spy>;
  let toast: jasmine.SpyObj<ToastService>;

  const config = (configuration_type: string, over: Record<string, unknown> = {}) => ({
    id: 7,
    name: 'Tienda demo',
    nit: '900123456',
    nit_dv: '8',
    nit_type: 'NIT',
    software_id: '11111111-2222-4333-8444-555555555555',
    software_pin_encrypted: '****',
    environment: 'test',
    enablement_status: 'not_started',
    configuration_type,
    ...over,
  });

  async function mount(configuration_type: string) {
    api = {
      getResolutions: jasmine.createSpy('getResolutions').and.returnValue(of({ data: [] })),
      getDianTestResults: jasmine.createSpy('getDianTestResults').and.returnValue(of({ data: null })),
      getDianConfigById: jasmine.createSpy('getDianConfigById').and.returnValue(
        of({
          data: config(configuration_type, {
            enablement_status: 'enabled',
            environment: 'production',
          }),
        }),
      ),
      getEnablementInheritance: jasmine.createSpy('getEnablementInheritance').and.returnValue(
        of({
          data: {
            available: true,
            target_environment: 'production',
            issuer_nit: '900123456',
            software_id: 'sw',
            legal_notice: 'Aviso legal de prueba',
          },
        }),
      ),
      updateDianConfig: jasmine
        .createSpy('updateDianConfig')
        .and.returnValue(of({ data: config(configuration_type) })),
      inheritEnablement: jasmine.createSpy('inheritEnablement').and.returnValue(of({})),
      runDianTestSet: jasmine.createSpy('runDianTestSet'),
      checkDianTestSetStatus: jasmine.createSpy('checkDianTestSetStatus'),
    };
    toast = jasmine.createSpyObj<ToastService>('ToastService', [
      'success',
      'error',
      'warning',
      'info',
    ]);
    TestBed.configureTestingModule({
      imports: [DianConfigWizardComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: DianConfigApiService, useValue: api },
        {
          provide: FiscalOperationsService,
          useValue: {
            getFiscalDataSettings: () =>
              of({ data: { fiscal_data: { nit: '900123456', nit_dv: '8' } } }),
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
        { provide: ToastService, useValue: toast },
      ],
    });
    const fixture = TestBed.createComponent(DianConfigWizardComponent);
    fixture.componentRef.setInput('initialConfig', config(configuration_type));
    fixture.componentRef.setInput('initialStep', 1);
    await fixture.whenStable();
    return fixture;
  }

  const panel = (root: HTMLElement) =>
    root.querySelector<HTMLElement>('app-dian-enablement-inheritance-panel');

  afterEach(() => TestBed.resetTestingModule());

  for (const type of ['support_document', 'payroll']) {
    it(`${type}: muestra el recuadro, hereda y lo oculta al quedar en producción`, async () => {
      const fixture = await mount(type);
      const box = panel(fixture.nativeElement)!;
      expect(box.textContent).toContain('Aviso legal de prueba');

      box.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
      await fixture.whenStable();
      box.querySelector<HTMLButtonElement>('app-button button')!.click();
      await fixture.whenStable();

      expect(api['inheritEnablement']).toHaveBeenCalledOnceWith(7);
      expect(fixture.componentInstance.alreadyInProduction()).toBe(true);
      expect(panel(fixture.nativeElement)).toBeNull();
    });
  }

  it('factura de venta: el recuadro no aparece aquí', async () => {
    const fixture = await mount('invoicing');
    expect(panel(fixture.nativeElement)).toBeNull();
    expect(api['getEnablementInheritance']).not.toHaveBeenCalled();
  });

  it('corregir solo el PIN y guardar limpia el error del recuadro', async () => {
    const fixture = await mount('support_document');
    api['inheritEnablement'].and.returnValue(
      throwError(
        () =>
          new HttpErrorResponse({ status: 422, error: { error_code: 'DIAN_CONFIG_004' } }),
      ),
    );
    const errorBanner = () =>
      panel(fixture.nativeElement)!.querySelectorAll('app-alert-banner').length > 1;

    const box = panel(fixture.nativeElement)!;
    box.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
    await fixture.whenStable();
    box.querySelector<HTMLButtonElement>('app-button button')!.click();
    await fixture.whenStable();
    expect(errorBanner()).toBeTrue();

    fixture.componentInstance.credentialsForm.patchValue({ software_pin: '12345' });
    fixture.componentInstance.saveCredentials();
    await fixture.whenStable();

    expect(api['updateDianConfig']).toHaveBeenCalledTimes(1);
    expect(panel(fixture.nativeElement)!.textContent).toContain('Aviso legal de prueba');
    expect(errorBanner()).toBeFalse();
  });

  it('si el set ya está aprobado, avisa y no le pregunta nada a la DIAN', async () => {
    const fixture = await mount('support_document');
    api['runDianTestSet'].and.returnValue(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 409,
            error: { error_code: 'DIAN_TEST_SET_ALREADY_APPROVED' },
          }),
      ),
    );
    // La pantalla bloquea los tipos sin set propio; aquí se mira la respuesta del servidor.
    Object.defineProperty(fixture.componentInstance, 'testSetBlocked', { value: () => null });
    Object.defineProperty(fixture.componentInstance, 'testNumberingId', { value: () => 9 });
    fixture.componentInstance.runTestSet();

    expect(api['runDianTestSet']).toHaveBeenCalledOnceWith(7, 9);
    expect(toast.warning).toHaveBeenCalledOnceWith(
      jasmine.stringMatching('La DIAN ya aprobó este set de pruebas'),
    );
    expect(api['checkDianTestSetStatus']).not.toHaveBeenCalled();
  });
});
