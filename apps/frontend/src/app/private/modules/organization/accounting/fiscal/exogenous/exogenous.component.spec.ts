import { TestBed } from '@angular/core/testing';
import { NO_ERRORS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { of } from 'rxjs';

import { OrgExogenousComponent } from './exogenous.component';
import { OrgExogenousService } from './services/org-exogenous.service';
import { ApiErrorService } from '../../../../../../core/services/api-error.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';

describe('OrgExogenousComponent (organización) — ?year= (C2 Parte C)', () => {
  function create(year: string | null) {
    TestBed.resetTestingModule();
    const params = convertToParamMap(year === null ? {} : { year });
    TestBed.configureTestingModule({
      imports: [OrgExogenousComponent],
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: OrgExogenousService,
          useValue: { getReports: () => of({ data: [] }), getStats: () => of({ data: null }) },
        },
        { provide: ApiErrorService, useValue: { humanize: () => '' } },
        { provide: CurrencyFormatService, useValue: {} },
        { provide: Router, useValue: { navigate: () => {} } },
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { queryParamMap: params }, queryParamMap: of(params) },
        },
      ],
    });
    TestBed.overrideComponent(OrgExogenousComponent, { set: { template: '', schemas: [NO_ERRORS_SCHEMA] } });
    return TestBed.createComponent(OrgExogenousComponent).componentInstance;
  }

  it('usa el año de ?year=', () => {
    expect(create('2025').selectedYear()).toBe(2025);
  });

  it('sin año o inválido usa el año actual', () => {
    const now = new Date().getFullYear();
    expect(create(null).selectedYear()).toBe(now);
    expect(create('20x5').selectedYear()).toBe(now);
  });
});
