import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';

import { DianTestSetPanelComponent } from './dian-test-set-panel.component';
import { FiscalPendingService } from '../../../../core/services/fiscal-pending.service';
import { PendingItem } from '../../../../core/models/fiscal-pending.model';
import type { DianConfigurationType } from '../fiscal-document-requirements';
import type { FiscalReadinessResolution } from '../fiscal-readiness.interface';
import { testSetBlockedReason } from '../dian-test-set-rules';

/** F5 fix P2-4: sin configuración DIAN, «Enviar set de pruebas» muestra lo que falta. */
describe('DianTestSetPanelComponent sin configuración DIAN', () => {
  const backendItems: PendingItem[] = [
    {
      key: 'dian.software_id',
      label: 'Software ID',
      detail: 'Falta el Software ID',
      family: 'invoicing',
      blocks_emission: true,
      action_route: '/admin/invoicing/activation',
    },
    {
      key: 'dian.test_set',
      label: 'Set de pruebas DIAN',
      family: 'invoicing',
      blocks_emission: true,
      action_route: '/admin/invoicing/activation',
    },
  ];
  const pending = {
    ensureFresh: jasmine.createSpy('ensureFresh').and.resolveTo(undefined),
    itemsFor: jasmine.createSpy('itemsFor').and.returnValue(backendItems),
  };
  let http: HttpTestingController;

  beforeEach(() => {
    pending.ensureFresh.calls.reset();
    TestBed.configureTestingModule({
      imports: [DianTestSetPanelComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        { provide: FiscalPendingService, useValue: pending },
      ],
    });
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    http.verify();
    TestBed.resetTestingModule();
  });

  it('el clic muestra la lista de lo que falta y no llama a la DIAN', async () => {
    const fixture = TestBed.createComponent(DianTestSetPanelComponent);
    fixture.componentRef.setInput('configId', null);
    fixture.componentRef.setInput('configurationType', 'invoicing');
    fixture.detectChanges();
    await fixture.whenStable();

    const button = Array.from(
      fixture.nativeElement.querySelectorAll('button') as NodeListOf<HTMLButtonElement>,
    ).find((b) => b.textContent?.includes('Enviar set de pruebas'));
    expect(button).withContext('botón visible sin configuración').toBeTruthy();
    expect(button!.disabled).toBeFalse();

    button!.click();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(pending.ensureFresh).toHaveBeenCalledWith('store');
    expect(fixture.componentInstance.missingRequirements().map((i) => i.key)).toEqual([
      'dian.config',
      'dian.software_id',
    ]);
    const list = fixture.nativeElement.querySelector('[data-testid="dian-test-set-missing"]');
    expect(list?.textContent).toContain('Así no va a funcionar el set de pruebas');
    expect(list?.textContent).toContain('Configuración DIAN');
    expect(list?.textContent).toContain('Software ID');
    expect(fixture.componentInstance.runConfirmVisible()).toBeFalse();
    http.expectNone(() => true);
  });
});

/** QUI-1426: solo numeración de pruebas, y nada si el tipo no tiene su set. */
describe('DianTestSetPanelComponent · candado del set', () => {
  const row = (
    id: number,
    over: Partial<FiscalReadinessResolution> = {},
  ): FiscalReadinessResolution => ({
    id,
    document_type: 'sales_invoice',
    prefix: 'SETP',
    resolution_number: '18760000001',
    range_from: 990000000,
    range_to: 995000000,
    current_number: 0,
    valid_from: '2020-01-01',
    valid_to: '2099-01-01',
    is_active: true,
    technical_key_set: true,
    ...over,
  });
  const real = row(2, {
    prefix: 'VEPR',
    resolution_number: '18764012345678',
    range_from: 1,
    range_to: 1000,
  });

  const render = async (
    type: DianConfigurationType,
    resolutions: FiscalReadinessResolution[],
  ) => {
    TestBed.configureTestingModule({
      imports: [DianTestSetPanelComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
      ],
    });
    const fixture = TestBed.createComponent(DianTestSetPanelComponent);
    fixture.componentRef.setInput('configId', 27);
    fixture.componentRef.setInput('configurationType', type);
    fixture.componentRef.setInput('resolutions', resolutions);
    fixture.detectChanges();
    await fixture.whenStable();
    return fixture;
  };

  afterEach(() => {
    TestBed.inject(HttpTestingController).verify();
    TestBed.resetTestingModule();
  });

  it('no ofrece la numeración real ni la de otro documento, y una elección vieja no se envía', async () => {
    const fixture = await render('invoicing', [
      row(1),
      real,
      row(3, { document_type: 'credit_note' }),
    ]);
    const panel = fixture.componentInstance;
    expect(panel.resolutionOptions().map((o) => o.value)).toEqual([1]);

    panel.resolutionControl.setValue(1);
    expect(panel.selectedResolutionId()).toBe(1);
    panel.resolutionControl.setValue(2);
    expect(panel.selectedResolutionId()).toBeNull();
    panel.runTestSet();
    expect(panel.errorText()).toContain('Elige la resolución');
  });

  it('solo con numeración real explica que falta la de pruebas', async () => {
    const fixture = await render('invoicing', [real]);
    expect(
      fixture.nativeElement.querySelector(
        '[data-testid="dian-test-set-no-numbering"]',
      )?.textContent,
    ).toContain('nunca usa tu numeración real');
  });

  (['support_document', 'payroll', 'equivalent_document'] as const)
    .filter((type) => testSetBlockedReason(type))
    .forEach((type) =>
      it(`${type}: botón bloqueado con la explicación`, async () => {
        const fixture = await render(type, [row(1)]);
        const host: HTMLElement = fixture.nativeElement;
        const button = Array.from(host.querySelectorAll('button')).find((b) =>
          b.textContent?.includes('Enviar set de pruebas'),
        );
        expect(button?.disabled).toBeTrue();
        expect(
          host.querySelector('[data-testid="dian-test-set-blocked"]')
            ?.textContent,
        ).toContain('todavía no puede enviar el set de pruebas');
      }),
    );
});
