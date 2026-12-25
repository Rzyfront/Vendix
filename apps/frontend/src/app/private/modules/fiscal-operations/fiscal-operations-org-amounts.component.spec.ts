import { TestBed, ComponentFixture } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { of } from 'rxjs';

import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { MenuFilterService } from '../../../core/services/menu-filter.service';
import { FiscalOperationsComponent } from './fiscal-operations.component';
import { FiscalOperationsService } from './services/fiscal-operations.service';
import { CurrencyFormatService } from '../../../shared/pipes/currency/currency.pipe';
import { OrganizationStoresService } from '../organization/stores/services/organization-stores.service';

/**
 * F6-R7 (DT-78): the organization panel is the only place where the amounts of
 * the NIT declarations and obligations are shown. The screens must render them
 * whenever the organization-scoped API returns them.
 */
describe('FiscalOperationsComponent — montos en el panel de la organización (F6-R7)', () => {
  let fixture: ComponentFixture<FiscalOperationsComponent>;

  function setup(tab: 'obligations' | 'declarations') {
    const service = jasmine.createSpyObj<FiscalOperationsService>('FiscalOperationsService', [
      'getOverview',
      'listObligations',
      'listDeclarations',
      'listCloseSessions',
      'listEvidence',
      'listHistory',
    ]);
    const empty = of({ success: true, data: [], meta: { total: 0 } });
    service.getOverview.and.returnValue(of({ success: true, data: {} }) as never);
    service.listObligations.and.returnValue(
      of({
        success: true,
        meta: { total: 1 },
        data: [
          {
            id: 1,
            type: 'vat',
            status: 'pending',
            period_year: 2026,
            period_month: 10,
            period_start: '2026-10-01',
            period_end: '2026-10-31',
            due_date: '2026-11-15',
            estimated_amount: 5678,
            final_amount: null,
            currency: 'COP',
          },
        ],
      }) as never,
    );
    service.listDeclarations.and.returnValue(
      of({
        success: true,
        meta: { total: 1 },
        data: [
          {
            id: 2,
            declaration_type: 'vat',
            status: 'draft',
            period_year: 2026,
            period_month: 10,
            period_start: '2026-10-01',
            period_end: '2026-10-31',
            total_payable: 1234,
          },
        ],
      }) as never,
    );
    service.listCloseSessions.and.returnValue(empty as never);
    service.listEvidence.and.returnValue(empty as never);
    service.listHistory.and.returnValue(empty as never);

    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: FiscalOperationsService, useValue: service },
        { provide: AuthFacade, useValue: { isOwner: () => true, hasAnyRole: () => false } },
        // C (H12): the component delegates fix-route gating to the menu filter;
        // these amount checks are about the org panel, so every route opens.
        { provide: MenuFilterService, useValue: { canOpenFiscalRoute: () => true } },
        {
          provide: OrganizationStoresService,
          useValue: { getAllStores: () => of([{ id: 7, name: 'Sede Norte' }]) },
        },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (v: unknown) => `$${v}` },
        },
        {
          provide: ActivatedRoute,
          useValue: {
            data: of({ tab }),
            queryParamMap: of(convertToParamMap({})),
            pathFromRoot: [{ snapshot: { data: { fiscalApiScope: 'organization' } } }],
          },
        },
      ],
    });
    fixture = TestBed.createComponent(FiscalOperationsComponent);
    fixture.detectChanges();
  }

  async function settle(): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';

  it('Declaraciones muestra el total a pagar de cada declaración', async () => {
    setup('declarations');
    await settle();
    expect(text()).toContain('$1234');
  });

  it('Obligaciones muestra el monto estimado cuando aún no hay monto final', async () => {
    setup('obligations');
    await settle();
    expect(text()).toContain('$5678');
  });

  it('R12 (DT-78): una obligación sin montos (proyección del NIT vista desde la tienda) muestra «—», nunca «$0»', () => {
    setup('obligations');
    const component = fixture.componentInstance;
    expect(component.obligationAmount({ final_amount: null, estimated_amount: null })).toBe('—');
    expect(component.obligationAmount({})).toBe('—');
    expect(component.obligationAmount({ final_amount: null, estimated_amount: 5678 })).toBe('$5678');
    expect(component.obligationAmount({ final_amount: 9000, estimated_amount: 5678 })).toBe('$9000');
  });
});
