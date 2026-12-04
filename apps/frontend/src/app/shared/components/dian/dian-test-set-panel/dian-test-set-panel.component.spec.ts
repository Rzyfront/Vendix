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
