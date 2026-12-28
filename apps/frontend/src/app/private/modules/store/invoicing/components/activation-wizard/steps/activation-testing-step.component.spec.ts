import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';

import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { DianConfigApiService } from '../../../../../../../shared/services/dian';
import { ActivationTestingStepComponent } from './activation-testing-step.component';

describe('ActivationTestingStepComponent · numeración de pruebas', () => {
  const row = {
    id: 1,
    document_type: 'sales_invoice',
    resolution_number: '18760000001',
    prefix: 'SETP',
    range_from: 990000000,
    range_to: 995000000,
    is_active: true,
  };

  function hasTestResolution(resolution: Record<string, unknown>): boolean {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        { provide: DianConfigApiService, useValue: { getTestResults: () => of(null) } },
        { provide: ToastService, useValue: {} },
      ],
    }).overrideComponent(ActivationTestingStepComponent, { set: { imports: [], template: '' } });
    const fixture = TestBed.createComponent(ActivationTestingStepComponent);
    fixture.componentRef.setInput('context', { axis: { resolutions: [resolution] }, config: null });
    return fixture.componentInstance.hasTestResolution();
  }

  it('reconoce la misma numeración que el panel que envía el set', () => {
    expect(hasTestResolution(row)).toBeTrue();
    // Las filas viejas sin tipo son facturas de venta.
    expect(hasTestResolution({ ...row, document_type: null })).toBeTrue();
    expect(hasTestResolution({ ...row, is_active: false })).toBeFalse();
    // Con otro rango el panel no la usaría aunque traiga el número de pruebas.
    expect(hasTestResolution({ ...row, range_from: 1, range_to: 100 })).toBeFalse();
  });
});
