import { TestBed } from '@angular/core/testing';
import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { of } from 'rxjs';

import { ExogenousComponent } from './exogenous.component';
import { ExogenousService } from './services/exogenous.service';
import { CurrencyFormatService } from '../../../../shared/pipes/currency/currency.pipe';
import { ToastService } from '../../../../shared/components/index';

describe('ExogenousComponent (tienda) — ?year= (C2 Parte C)', () => {
  function create(year: string | null) {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      imports: [ExogenousComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: ExogenousService,
          useValue: { getReports: () => of({ data: [] }), getStats: () => of({ data: null }) },
        },
        { provide: CurrencyFormatService, useValue: {} },
        { provide: ToastService, useValue: {} },
        { provide: Router, useValue: { navigate: () => {} } },
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: { queryParamMap: convertToParamMap(year === null ? {} : { year }) },
          },
        },
      ],
    });
    TestBed.overrideComponent(ExogenousComponent, { set: { template: '', schemas: [NO_ERRORS_SCHEMA] } });
    return TestBed.createComponent(ExogenousComponent).componentInstance;
  }

  it('usa el año de ?year=', () => {
    expect(create('2025').selectedYear).toBe(2025);
  });

  it('sin año o con año inválido usa el año actual', () => {
    const now = new Date().getFullYear();
    expect(create(null).selectedYear).toBe(now);
    expect(create('abc').selectedYear).toBe(now);
    expect(create('25').selectedYear).toBe(now);
  });
});
