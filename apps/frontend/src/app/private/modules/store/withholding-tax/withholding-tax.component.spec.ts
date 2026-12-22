import { CurrencyFormatService } from '../../../../shared/pipes/currency/currency.pipe';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { HttpErrorResponse } from '@angular/common/http';
import { of, throwError } from 'rxjs';
import { WithholdingTaxComponent } from './withholding-tax.component';
import { WithholdingTaxService } from './services/withholding-tax.service';

describe('WithholdingTaxComponent (store shell) — RQ5.3 / RQ5.4', () => {
  const service = jasmine.createSpyObj<WithholdingTaxService>(
    'WithholdingTaxService',
    ['getStats', 'getUvtValues', 'createUvtValue', 'inheritUvtValue'],
  );

  const setup = async () => {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        {
          provide: CurrencyFormatService,
          useValue: {
            currencySymbol: signal('$'), currencyFormatStyle: () => 'comma_dot',
            currencyDecimals: () => 0, loadCurrency: () => {}, format: (v: number) => String(v),
          },
        },
        { provide: WithholdingTaxService, useValue: service },
      ],
    });
    const fixture = TestBed.createComponent(WithholdingTaxComponent);
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture;
  };

  it('maps the real stats contract and shows KPI icons', async () => {
    service.getStats.and.returnValue(
      of({
        data: {
          active_concepts: 4,
          current_uvt_value: 52374,
          monthly: { total_withheld: 1000 },
          yearly: { total_withheld: 5000 },
        },
      }),
    );
    const fixture = await setup();
    const cmp = fixture.componentInstance;
    expect(cmp.stats()?.current_uvt).toBe(52374);
    expect(cmp.stats()?.month_withholdings).toBe(1000);
    expect(cmp.stats()?.year_withholdings).toBe(5000);
    expect(cmp.missingUvt()).toBeFalse();
    expect(fixture.nativeElement.querySelectorAll('app-stats').length).toBe(4);
  });

  it('without the UVT of the year shows the R11 message and a Registrar UVT action', async () => {
    service.getStats.and.returnValue(
      of({ data: { active_concepts: 1, current_uvt_value: null } }),
    );
    const fixture = await setup();
    const text: string = fixture.nativeElement.textContent;
    expect(fixture.componentInstance.missingUvt()).toBeTrue();
    expect(text).toContain(
      `Aún no está disponible el valor de la UVT ${new Date().getFullYear()} en Vendix.`,
    );
    expect(text).toContain('Registrar UVT');
  });

  it('QUI-1207: con la UVT del año anterior lo avisa y muestra el año y el valor usados', async () => {
    const year = new Date().getFullYear();
    service.getStats.and.returnValue(
      of({
        data: {
          active_concepts: 1,
          current_uvt_value: 52374,
          current_uvt_year: year - 1,
          current_uvt_is_fallback: true,
        },
      }),
    );
    const fixture = await setup();
    const text: string = fixture.nativeElement.textContent.replace(/\s+/g, ' ');
    expect(text).toContain(`Falta la UVT ${year}`);
    expect(text).toContain(`se calculan con la de ${year - 1} (52374)`);
  });

  it('QUI-1207: «Usar la oficial» quita el valor propio del año y recarga', async () => {
    service.getStats.and.returnValue(of({ data: { current_uvt_value: 60000 } }));
    service.inheritUvtValue.and.returnValue(of({}));
    const fixture = await setup();
    service.getStats.calls.reset();
    fixture.componentInstance.onInheritUvt(2026);
    expect(service.inheritUvtValue).toHaveBeenCalledOnceWith(2026);
    expect(service.getStats).toHaveBeenCalledTimes(1);
  });

  it('shows an error state (not zeros) when stats fail to load', async () => {
    service.getStats.and.returnValue(
      throwError(() => new HttpErrorResponse({ status: 500 })),
    );
    const fixture = await setup();
    expect(fixture.componentInstance.loadError()).toBeTruthy();
    expect(fixture.nativeElement.textContent).toContain(
      'No se pudieron cargar las cifras de retenciones',
    );
  });
});
