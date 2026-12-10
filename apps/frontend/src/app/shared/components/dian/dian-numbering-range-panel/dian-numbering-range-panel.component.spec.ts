import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { NEVER, of } from 'rxjs';

import {
  ALL_DIAN_CAPABILITIES,
  DIAN_API_CONTEXT,
  DianConfigApiService,
  type DianApiContext,
} from '../../../services/dian';
import { DianNumberingRangePanelComponent } from './dian-numbering-range-panel.component';

describe('DianNumberingRangePanelComponent · tienda al sincronizar', () => {
  const batch = [{ resolution_number: '18764000001', prefix: 'FE' }] as never[];

  function setup(context: Partial<DianApiContext>) {
    const api = jasmine.createSpyObj<DianConfigApiService>('DianConfigApiService', [
      'getNumberingRanges',
      'applyNumberingRanges',
    ]);
    api.getNumberingRanges.and.returnValue(NEVER as never);
    api.applyNumberingRanges.and.returnValue(of({ success: true, data: { applied: 1, failed: 0, results: [] } }) as never);
    TestBed.configureTestingModule({
      providers: [
        { provide: DianConfigApiService, useValue: api },
        {
          provide: DIAN_API_CONTEXT,
          useValue: {
            basePath: () => 'organization/invoicing',
            capabilities: () => ALL_DIAN_CAPABILITIES,
            ...context,
          } satisfies DianApiContext,
        },
      ],
    });
    const fixture = TestBed.createComponent(DianNumberingRangePanelComponent);
    fixture.componentRef.setInput('configId', 5);
    fixture.detectChanges();
    return { cmp: fixture.componentInstance, api };
  }

  it('ORGANIZATION: carga las tiendas y no aplica sin tienda elegida', () => {
    const { cmp, api } = setup({
      requiresNumberingStore: () => true,
      loadNumberingStores: () => of([{ id: 11, name: 'Tienda Norte' }]),
    });
    expect(cmp.requiresStore()).toBeTrue();
    expect(cmp.storeOptions()).toEqual([{ value: 11, label: 'Tienda Norte' }]);
    cmp.applySelected(batch);
    expect(api.applyNumberingRanges).not.toHaveBeenCalled();
  });

  it('ORGANIZATION: la petición de aplicar incluye store_id', () => {
    const { cmp, api } = setup({
      requiresNumberingStore: () => true,
      loadNumberingStores: () => of([{ id: 11, name: 'Tienda Norte' }]),
    });
    cmp.onStoreChange(11);
    cmp.applySelected(batch);
    const body = api.applyNumberingRanges.calls.mostRecent().args[1];
    expect(body.store_id).toBe(11);
    expect(body.ranges).toEqual([{ resolution_number: '18764000001', prefix: 'FE' }]);
  });

  it('STORE: no pide tienda y la petición no lleva store_id', () => {
    const { cmp, api } = setup({});
    expect(cmp.requiresStore()).toBeFalse();
    cmp.applySelected(batch);
    const body = api.applyNumberingRanges.calls.mostRecent().args[1];
    expect('store_id' in body).toBeFalse();
  });

  it('ORGANIZATION: si requiresStore pasa a true despues, carga las tiendas una sola vez', () => {
    const requires = signal(false);
    const load = jasmine.createSpy('loadNumberingStores').and.returnValue(of([{ id: 11, name: 'Tienda Norte' }]));
    const { cmp } = setup({
      requiresNumberingStore: () => requires(),
      loadNumberingStores: load,
    });
    expect(load).not.toHaveBeenCalled();
    requires.set(true);
    TestBed.tick();
    expect(load).toHaveBeenCalledTimes(1);
    expect(cmp.storeOptions()).toEqual([{ value: 11, label: 'Tienda Norte' }]);
    requires.set(false);
    TestBed.tick();
    requires.set(true);
    TestBed.tick();
    expect(load).toHaveBeenCalledTimes(1);
  });
});
