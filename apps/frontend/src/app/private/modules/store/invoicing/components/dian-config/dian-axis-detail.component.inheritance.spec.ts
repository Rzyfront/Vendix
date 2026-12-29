import { CUSTOM_ELEMENTS_SCHEMA, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { Actions } from '@ngrx/effects';
import { Store } from '@ngrx/store';
import { EMPTY, of } from 'rxjs';

import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { DianConfigApiService } from '../../../../../../shared/services/dian';
import { PanelHistoryService } from '../../../../../../shared/services/panel-history.service';
import { DianAxisDetailComponent } from './dian-axis-detail.component';

/** QUI-1428: el detalle ofrece heredar con la misma condición que la factura. */
describe('DianAxisDetailComponent — heredar habilitación', () => {
  async function offers(type: string, fiscal_scope: string, canWrite: boolean) {
    const paramMap = convertToParamMap({ configurationType: type });
    const hasPermission = jasmine.createSpy('hasPermission').and.returnValue(canWrite);
    TestBed.configureTestingModule({
      imports: [DianAxisDetailComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: ActivatedRoute, useValue: { paramMap: of(paramMap), snapshot: { paramMap } } },
        { provide: Actions, useValue: EMPTY },
        { provide: Store, useValue: { dispatch: () => undefined } },
        { provide: ToastService, useValue: {} },
        { provide: PanelHistoryService, useValue: {} },
        { provide: AuthFacade, useValue: { hasPermission } },
        {
          provide: DianConfigApiService,
          useValue: {
            getFiscalReadiness: () =>
              of({ data: { fiscal_scope, axes: [{ configuration_type: type, config_id: 7 }] } }),
            getDianConfigById: () => of({ data: null }),
            getDianTestResults: () => of({ data: null }),
          },
        },
      ],
    });
    // Solo importa qué paneles monta el detalle, no lo que hace cada uno.
    TestBed.overrideComponent(DianAxisDetailComponent, {
      set: { imports: [], schemas: [CUSTOM_ELEMENTS_SCHEMA] },
    });
    const fixture = TestBed.createComponent(DianAxisDetailComponent);
    await fixture.whenStable();
    const root: HTMLElement = fixture.nativeElement;
    if (hasPermission.calls.any()) expect(hasPermission).toHaveBeenCalledWith('invoicing:write');
    if (type === 'payroll') {
      // La nómina monta su propia guía, y es ella la que muestra el recuadro.
      const guide = root.querySelector('app-dian-payroll-enablement');
      if (fiscal_scope === 'ORGANIZATION') {
        // Desde la tienda no se configura: se dice dónde.
        expect(guide).toBeNull();
        expect(root.querySelector('app-alert-banner')?.textContent).toContain(
          'desde el panel de la organización',
        );
        return false;
      }
      expect(guide).not.toBeNull();
      return (guide as unknown as { offersInheritance: boolean }).offersInheritance;
    }
    if (fiscal_scope === 'ORGANIZATION') {
      // QUI-1451: la tienda ve su estado en solo lectura, sin pasos que ejecutar.
      expect(root.querySelector('app-managed-invoicing')).not.toBeNull();
      expect(root.querySelector('app-dian-support-test-set-panel')).toBeNull();
      return false;
    }
    expect(root.querySelector(
        type === 'support_document'
          ? 'app-dian-support-test-set-panel'
          : 'app-dian-test-set-panel',
      )).not.toBeNull();
    return root.querySelector('app-dian-enablement-inheritance-panel') !== null;
  }

  afterEach(() => TestBed.resetTestingModule());

  for (const type of ['support_document', 'payroll']) {
    it(`${type}: lo ofrece a quien puede escribir en su tienda`, async () => {
      expect(await offers(type, 'STORE', true)).toBeTrue();
    });
    it(`${type}: no lo ofrece a quien solo puede ver`, async () => {
      expect(await offers(type, 'STORE', false)).toBeFalse();
    });
    it(`${type}: no lo ofrece si la habilitación es de la organización`, async () => {
      expect(await offers(type, 'ORGANIZATION', true)).toBeFalse();
    });
  }

  it('factura de venta: el recuadro no aparece aquí', async () => {
    expect(await offers('invoicing', 'STORE', true)).toBeFalse();
  });
});
