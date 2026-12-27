import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { NEVER, of } from 'rxjs';

import {
  ALL_DIAN_CAPABILITIES,
  DIAN_API_CONTEXT,
  DianConfigApiService,
  type DianApiContext,
  type DianNumberingRange,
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

  it('ORGANIZATION: reparte varias numeraciones entre tiendas en una sola petición', () => {
    const { cmp, api } = setup({
      requiresNumberingStore: () => true,
      loadNumberingStores: () =>
        of([
          { id: 11, name: 'Tienda Norte' },
          { id: 12, name: 'Tienda Sur' },
        ]),
    });
    const range = (prefix: string, resolution_number: string, local: object | null = null) =>
      ({ prefix, resolution_number, local }) as unknown as DianNumberingRange;
    const first = range('FE', '18764000001');
    const second = range('SUR', '18764000002');
    const owned = range('OES', '18764000003', {
      stores: [{ id: 13, name: 'Tienda Oeste' }],
    });

    cmp.onRowStoreChange(first, 11);
    cmp.applySelected([first, second]);
    // A la segunda le falta tienda: no se envía nada.
    expect(api.applyNumberingRanges).not.toHaveBeenCalled();

    cmp.onRowStoreChange(second, 12);
    expect(cmp.ownerNames(owned)).toBe('Tienda Oeste');
    cmp.applySelected([first, second, owned]);
    const body = api.applyNumberingRanges.calls.mostRecent().args[1];
    expect(body.store_id).toBeUndefined();
    expect(body.ranges.map((r) => [r.prefix, r.store_id])).toEqual([
      ['FE', 11],
      ['SUR', 12],
      ['OES', 13],
    ]);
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

describe('DianNumberingRangePanelComponent · tipo de documento y otras cuentas (QUI-1429)', () => {
  const range = (over: Partial<DianNumberingRange>): DianNumberingRange => ({
    resolution_number: '18764000001',
    prefix: 'VEPR',
    range_from: 1,
    range_to: 1000,
    valid_from: '2026-12-25T00:00:00.000Z',
    valid_to: '2028-12-25T00:00:00.000Z',
    resolution_date: '2026-12-25T00:00:00.000Z',
    local: null,
    differences: [],
    technical_key_matches: null,
    technical_key_shape: { length: 64, charset: 'hex' },
    status: 'missing_local',
    is_habilitation_numbering: false,
    document_type: 'sales_invoice',
    blocked_reason: null,
    registered_elsewhere: null,
    ...over,
  });

  function query(ranges: DianNumberingRange[]) {
    const api = jasmine.createSpyObj<DianConfigApiService>('DianConfigApiService', [
      'getNumberingRanges',
      'applyNumberingRanges',
    ]);
    api.getNumberingRanges.and.returnValue(
      of({
        success: true,
        data: {
          dian_configuration_id: 5,
          nit: '900123456',
          software_id: 's',
          environment: 'production',
          config_environment: 'production',
          queried_at: '2026-12-26T00:00:00.000Z',
          ranges,
          local_only: [],
          outcome: 'ranges',
          operation_code: null,
          operation_description: null,
        },
      }) as never,
    );
    TestBed.configureTestingModule({
      providers: [
        { provide: DianConfigApiService, useValue: api },
        {
          provide: DIAN_API_CONTEXT,
          useValue: {
            basePath: () => 'store/invoicing',
            capabilities: () => ALL_DIAN_CAPABILITIES,
          } satisfies DianApiContext,
        },
      ],
    });
    const fixture = TestBed.createComponent(DianNumberingRangePanelComponent);
    fixture.componentRef.setInput('configId', 5);
    fixture.componentInstance.query();
    fixture.detectChanges();
    return { cmp: fixture.componentInstance, text: () => fixture.nativeElement.textContent as string };
  }

  it('la lista no viene marcada', () => {
    const { cmp } = query([range({}), range({ prefix: 'VNDS' })]);
    expect(cmp.selectableCount()).toBe(2);
    expect(cmp.selectedCount()).toBe(0);
  });

  it('una numeración de otro tipo no se puede marcar y dice por qué', () => {
    const { cmp, text } = query([
      range({}),
      range({ prefix: 'VEDS', document_type: null, blocked_reason: 'No sirve para facturas de venta' }),
    ]);
    cmp.toggleAllSelectable();
    expect([...cmp.selectedKeys()]).toEqual(['VEPR|18764000001']);
    expect(text()).toContain('No sirve para facturas de venta');
  });

  it('avisa en la fila y en la confirmación que el prefijo ya está en otra cuenta', () => {
    const taken = range({
      prefix: 'VEND',
      registered_elsewhere: {
        ranges: [{ document_type: 'sales_invoice', from: 1, to: 1000 }],
        blocks_sync: true,
      },
    });
    const { cmp, text } = query([taken]);
    expect(text()).toContain('El prefijo VEND ya está registrado con este mismo NIT en otra cuenta');
    expect(cmp.applyConfirmationMessage([taken])).toContain('no se podrá registrar aquí');
  });

  it('la confirmación nombra el tipo y no habla de clave técnica en documento soporte', () => {
    const support = range({ prefix: 'VEDS', document_type: 'support_document', technical_key_shape: null });
    const { cmp } = query([support]);
    const message = cmp.applyConfirmationMessage([support]);
    expect(message).toContain('Documento soporte');
    expect(message).not.toContain('se sobrescribirá la clave técnica');
  });
});
