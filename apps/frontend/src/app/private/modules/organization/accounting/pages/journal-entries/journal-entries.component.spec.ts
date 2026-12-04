import { TestBed, ComponentFixture } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { HttpErrorResponse } from '@angular/common/http';
import { of, throwError } from 'rxjs';

import { OrgJournalEntriesComponent } from './journal-entries.component';
import { OrgAccountingService } from '../../services/org-accounting.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';

/**
 * FQ2 (RQ2.8, RQ2.9) — Libro diario: si la carga falla se ve el mensaje real
 * y «Reintentar»; nunca «Sin asientos» ni el texto crudo de la red.
 */
describe('OrgJournalEntriesComponent — fallo de carga (FQ2)', () => {
  let fixture: ComponentFixture<OrgJournalEntriesComponent>;
  let getEntries: jasmine.Spy;

  function setup(first: unknown) {
    getEntries = jasmine.createSpy('getJournalEntries').and.returnValues(first, of({
      data: [],
      meta: { total: 0, page: 1, limit: 25, totalPages: 1 },
    }));
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: OrgAccountingService, useValue: { getJournalEntries: getEntries } },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (v: unknown) => String(v) },
        },
        {
          provide: ActivatedRoute,
          useValue: {
            queryParamMap: of(convertToParamMap({})),
            snapshot: { queryParamMap: convertToParamMap({}) },
          },
        },
      ],
    });
    fixture = TestBed.createComponent(OrgJournalEntriesComponent);
    fixture.detectChanges();
  }

  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';

  it('un error de red muestra «No pudimos cargar los asientos» con Reintentar, nunca «Sin asientos»', () => {
    setup(throwError(() => new HttpErrorResponse({ status: 0, error: new ProgressEvent('error') })));
    fixture.detectChanges();

    expect(text()).toContain('No pudimos cargar los asientos');
    expect(text()).toContain('Revisa tu conexión');
    expect(text()).not.toContain('Sin asientos');
    expect(text()).not.toContain('Http failure');
    expect(text()).toContain('Reintentar');
  });

  it('un 500 con número de soporte lo muestra en el estado de error', () => {
    setup(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 500,
            error: { error_code: 'SYS_INTERNAL_001', request_id: 'req-88' },
          }),
      ),
    );
    fixture.detectChanges();

    expect(text()).toContain('req-88');
  });

  it('Reintentar vuelve a pedir los asientos y limpia el error', () => {
    setup(throwError(() => new HttpErrorResponse({ status: 409, error: { error_code: 'SYS_IN_USE_001' } })));
    fixture.detectChanges();
    expect(getEntries).toHaveBeenCalledTimes(1);

    const retry = Array.from(
      (fixture.nativeElement as HTMLElement).querySelectorAll('app-empty-state button'),
    ).find((b) => b.textContent?.includes('Reintentar')) as HTMLButtonElement;
    retry.click();
    fixture.detectChanges();

    expect(getEntries).toHaveBeenCalledTimes(2);
    expect(text()).not.toContain('No pudimos cargar los asientos');
  });
});
