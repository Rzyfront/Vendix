import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { of } from 'rxjs';

import { OrgChartOfAccountsComponent } from './chart-of-accounts.component';
import { OrgAccountingService } from '../../services/org-accounting.service';

/** C-22 — la clase 4 del plan de cuentas se lee «Ingresos», nunca «revenue». */
describe('OrgChartOfAccountsComponent — etiquetas de tipo (C-22)', () => {
  function setup(storeId?: string) {
    const getChart = jasmine.createSpy('getChartOfAccounts').and.returnValue(
      of({
        success: true,
        data: [
          { id: 1, code: '4', name: 'INGRESOS', account_type: 'revenue', accepts_entries: false },
        ],
      }),
    );
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: OrgAccountingService, useValue: { getChartOfAccounts: getChart } },
        {
          provide: ActivatedRoute,
          useValue: {
            queryParamMap: of(convertToParamMap(storeId ? { store_id: storeId } : {})),
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(OrgChartOfAccountsComponent);
    fixture.detectChanges();
    return { fixture, getChart };
  }

  it('«revenue» se muestra como «Ingresos»', async () => {
    const { fixture } = setup();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.componentInstance.typeLabel('revenue')).toBe('Ingresos');
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('Ingresos');
    expect(text).not.toContain('revenue');
  });

  it('con tienda elegida envía store_id; consolidado no lo envía', () => {
    expect(setup('7').getChart).toHaveBeenCalledWith(jasmine.objectContaining({ store_id: '7' }));
    TestBed.resetTestingModule();
    const consolidated = setup().getChart.calls.mostRecent().args[0];
    expect('store_id' in consolidated).toBeFalse();
  });
});
