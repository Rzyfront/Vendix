import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { PayrollPilaPageComponent } from './payroll-pila-page.component';
import { PayrollService } from '../services/payroll.service';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { PilaReport } from '../interfaces/payroll.interface';

describe('PayrollPilaPageComponent · avisos antes de descargar (FQ3 r1 · P2-3)', () => {
  const render = async (warnings: string[] | undefined) => {
    const report = { year: 2026, month: 5, employees: [], totals: {}, warnings } as unknown as PilaReport;
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: PayrollService,
          useValue: {
            getPilaReport: () => of({ data: report }),
            getPilaSubmissions: () => of({ data: [] }),
          },
        },
        { provide: CurrencyFormatService, useValue: { loadCurrency: () => undefined, format: (v: number) => `${v}` } },
        { provide: ToastService, useValue: { show: () => undefined, success: () => undefined, error: () => undefined } },
      ],
    });
    TestBed.overrideComponent(PayrollPilaPageComponent, {
      set: { imports: [], schemas: [NO_ERRORS_SCHEMA] },
    });
    const fixture = TestBed.createComponent(PayrollPilaPageComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  };

  it('shows each missing or invalid administrator code before the download', async () => {
    const el = await render([
      'Ada Lovelace: falta el código PILA de EPS (p. ej. «EPS010»): en la ficha del empleado va el código de la administradora, no su nombre',
    ]);
    const box = el.querySelector('[data-testid="pila-data-warnings"]');
    expect(box).not.toBeNull();
    expect(box!.textContent).toContain('el operador la rechaza');
    expect(box!.textContent).toContain('Ada Lovelace: falta el código PILA de EPS');
  });

  it('no warnings → no box', async () => {
    const el = await render([]);
    expect(el.querySelector('[data-testid="pila-data-warnings"]')).toBeNull();
  });
});
