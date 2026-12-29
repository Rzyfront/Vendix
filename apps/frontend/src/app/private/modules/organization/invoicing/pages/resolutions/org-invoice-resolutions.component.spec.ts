import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { of } from 'rxjs';

import { ApiErrorService } from '../../../../../../core/services/api-error.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { FiscalRequirementsService } from '../../../../../../shared/services/fiscal-requirements.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { OrgInvoicingService, OrgResolutionRow } from '../../services/org-invoicing.service';
import { OrgInvoiceResolutionsComponent } from './org-invoice-resolutions.component';
import { OrganizationStoresService } from '../../../stores/services/organization-stores.service';

describe('OrgInvoiceResolutionsComponent edicion y cambio de tipo', () => {
  function configure(scope: 'ORGANIZATION' | 'STORE' = 'ORGANIZATION'): void {
    const service = jasmine.createSpyObj<OrgInvoicingService>('OrgInvoicingService', [
      'getResolutions',
      'getResolutionsInUse',
      'updateResolution',
      'createResolution',
    ]);
    service.getResolutions.and.returnValue(of({ success: true, data: [] } as any));
    service.getResolutionsInUse.and.returnValue(
      of({ success: true, data: { accounting_entity_id: 1, items: [] } } as any),
    );
    service.updateResolution.and.returnValue(of({ success: true, data: {} } as any));

    TestBed.configureTestingModule({
      providers: [
        { provide: OrgInvoicingService, useValue: service },
        { provide: AuthFacade, useValue: { fiscalScope: () => scope } },
        { provide: ApiErrorService, useValue: { humanize: () => 'error' } },
        { provide: FiscalRequirementsService, useValue: { presentFiscalError: () => false } },
        { provide: Router, useValue: { navigate: () => Promise.resolve(true) } },
        {
          provide: ActivatedRoute,
          useValue: { queryParamMap: of(convertToParamMap({})) },
        },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['info', 'success']) },
        {
          provide: OrganizationStoresService,
          useValue: {
            getAllStores: () =>
              of([
                { id: 11, name: 'Tienda Norte' },
                { id: 12, name: 'Tienda Sur' },
              ]),
          },
        },
      ],
    });
  }

  it('al editar una serie sin uso, cambiar el tipo actualiza selectedType e isInternalSeries', () => {
    configure();
    const cmp = TestBed.runInInjectionContext(() => new OrgInvoiceResolutionsComponent());
    const row = {
      id: 3,
      document_type: 'sales_invoice',
      resolution_number: '18764000001234',
      prefix: 'FE',
      range_from: 1,
      range_to: 1000,
      current_number: 0,
      valid_from: '2026-01-01T00:00:00.000Z',
      valid_to: '2027-01-01T00:00:00.000Z',
      resolution_date: '2026-01-01T00:00:00.000Z',
      is_active: true,
    } as unknown as OrgResolutionRow;

    cmp.openEditModal(row);
    expect(cmp.isInternalSeries()).toBeFalse();

    cmp.resolutionForm.controls.document_type.setValue('credit_note');

    expect(cmp.selectedType()).toBe('credit_note');
    expect(cmp.isInternalSeries()).toBeTrue();
    // Serie interna: el numero de resolucion deja de ser obligatorio.
    cmp.resolutionForm.controls.resolution_number.setValue('');
    expect(cmp.resolutionForm.controls.resolution_number.valid).toBeTrue();
  });

  describe('ClTec en edicion', () => {
    const row = {
      id: 3,
      store_id: 11,
      document_type: 'sales_invoice',
      resolution_number: '18764000001234',
      prefix: 'FE',
      range_from: 1,
      range_to: 1000,
      current_number: 0,
      valid_from: '2026-01-01T00:00:00.000Z',
      valid_to: '2027-01-01T00:00:00.000Z',
      resolution_date: '2026-01-01T00:00:00.000Z',
      is_active: true,
    } as unknown as OrgResolutionRow;

    function setup() {
      configure();
      const cmp = TestBed.runInInjectionContext(() => new OrgInvoiceResolutionsComponent());
      const service = TestBed.inject(OrgInvoicingService) as jasmine.SpyObj<OrgInvoicingService>;
      return { cmp, service };
    }

    it('con la ClTec vacia no la envia (el backend conserva la guardada)', () => {
      const { cmp, service } = setup();
      cmp.openEditModal(row);
      expect(cmp.resolutionForm.valid).toBeTrue();
      cmp.resolutionForm.controls.range_to.setValue(2000);
      cmp.submitResolution();
      const [id, payload] = service.updateResolution.calls.mostRecent().args as [number, any];
      expect(id).toBe(3);
      expect('technical_key' in payload).toBeFalse();
    });

    it('si el usuario teclea una ClTec nueva, la envia', () => {
      const { cmp, service } = setup();
      cmp.openEditModal(row);
      cmp.resolutionForm.controls.technical_key.setValue(' abc123 ');
      cmp.submitResolution();
      const payload = service.updateResolution.calls.mostRecent().args[1] as any;
      expect(payload.technical_key).toBe('abc123');
    });
  });

  describe('F8 · establecimiento', () => {
    const base = {
      document_type: 'sales_invoice',
      resolution_number: '18764000001234',
      range_from: 1,
      range_to: 1000,
      valid_from: '2026-01-01T00:00:00.000Z',
      valid_to: '2027-01-01T00:00:00.000Z',
      resolution_date: '2026-01-01T00:00:00.000Z',
      is_active: true,
    };

    function setup() {
      configure();
      const cmp = TestBed.runInInjectionContext(() => new OrgInvoiceResolutionsComponent());
      const service = TestBed.inject(OrgInvoicingService) as jasmine.SpyObj<OrgInvoicingService>;
      return { cmp, service };
    }

    it('la columna Tienda muestra el nombre (store.name o la tienda de la asignación), nunca ids ni «Toda la organización»', () => {
      const { cmp } = setup();
      cmp.rows.set([
        { ...base, id: 1, prefix: 'FE', current_number: 37, store_id: 11, store: { id: 11, name: 'Tienda Norte', slug: 'n' } },
        {
          ...base,
          id: 2,
          prefix: 'TB',
          current_number: 0,
          establishment_store_ids: [12],
          establishments: [{ store_name: 'Tienda Sur' }],
        },
        { ...base, id: 3, prefix: 'NC', current_number: 0, document_type: 'credit_note', store_id: 11, store: { id: 11, name: 'Tienda Norte', slug: 'n' } },
      ] as unknown as OrgResolutionRow[]);

      const labels = cmp.filteredRows().map((row: any) => row.store_label);
      expect(labels).toEqual(['Tienda Norte', 'Tienda Sur', 'Tienda Norte']);
      expect(labels.join(' ')).not.toMatch(/Toda la organización/);
      expect(cmp.tableColumns.some((c) => c.key === 'store_label' && c.label === 'Tienda')).toBeTrue();
    });

    it('el filtro por tienda deja solo las resoluciones de esa tienda', () => {
      const { cmp } = setup();
      cmp.rows.set([
        { ...base, id: 1, prefix: 'FE', current_number: 37, store_id: 11 },
        { ...base, id: 2, prefix: 'TB', current_number: 0, store_id: 12 },
        { ...base, id: 3, prefix: 'NC', current_number: 0, document_type: 'credit_note', store_id: 12 },
      ] as unknown as OrgResolutionRow[]);
      cmp.filterValues.set({ store: '12' });

      expect(cmp.filteredRows().map((row) => row.prefix)).toEqual(['TB', 'NC']);
      expect(cmp.hasActiveFilters()).toBeTrue();
      const config = cmp.filterConfigs().find((f) => f.key === 'store')!;
      expect(config.options!.map((o) => o.label)).toEqual([
        'Todas las tiendas',
        'Tienda Norte',
        'Tienda Sur',
      ]);
    });

    it('la tienda es un selector único obligatorio y vacío bloquea el guardado', () => {
      const { cmp, service } = setup();
      cmp.openCreateModal();
      const control = cmp.resolutionForm.controls.store_id;
      expect(control.hasError('required')).toBeTrue();
      cmp.resolutionForm.patchValue({
        resolution_number: '18764000009999',
        prefix: 'FE2',
        range_from: 1,
        range_to: 5000,
        resolution_date: '2026-12-01',
        valid_from: '2026-12-01',
        valid_to: '2028-12-01',
      });
      cmp.submitResolution();
      expect(service.createResolution).not.toHaveBeenCalled();
    });

    it('el alta envía store_id (número) y no envía establishment_store_ids', () => {
      const { cmp, service } = setup();
      service.createResolution.and.returnValue(of({ success: true, data: {} } as any));
      cmp.openCreateModal();
      cmp.resolutionForm.patchValue({
        store_id: 12,
        resolution_number: '18764000009999',
        prefix: 'FE2',
        range_from: 1,
        range_to: 5000,
        resolution_date: '2026-12-01',
        valid_from: '2026-12-01',
        valid_to: '2028-12-01',
      });
      cmp.submitResolution();
      const payload = service.createResolution.calls.mostRecent().args[0] as any;
      expect(payload.store_id).toBe(12);
      expect('establishment_store_ids' in payload).toBeFalse();
    });

    it('la edición envía store_id si el usuario la cambió', () => {
      const { cmp, service } = setup();
      const row = { ...base, id: 2, prefix: 'TB', current_number: 0, store_id: 11 } as unknown as OrgResolutionRow;
      cmp.openEditModal(row);
      expect(cmp.resolutionForm.controls.store_id.value).toBe(11);
      cmp.resolutionForm.controls.store_id.setValue(12);
      cmp.resolutionForm.controls.store_id.markAsDirty();
      cmp.submitResolution();
      const payload = service.updateResolution.calls.mostRecent().args[1] as any;
      expect(payload.store_id).toBe(12);
      expect('establishment_store_ids' in payload).toBeFalse();
    });

    it('P1-2 · la edición NO envía store_id si el usuario no la tocó', () => {
      const { cmp, service } = setup();
      const row = { ...base, id: 2, prefix: 'TB', current_number: 37, store_id: 11 } as unknown as OrgResolutionRow;
      cmp.openEditModal(row);
      cmp.resolutionForm.patchValue({ valid_to: '2027-06-30' });
      cmp.submitResolution();
      const payload = service.updateResolution.calls.mostRecent().args[1] as any;
      expect('store_id' in payload).toBeFalse();
      expect(payload.valid_to).toBe('2027-06-30');
    });

    it('P1-2 · una fila compartida muestra «Compartida por» con TODAS sus tiendas', () => {
      const { cmp, service } = setup();
      const shared = {
        ...base,
        id: 5,
        prefix: 'NCVS',
        current_number: 7,
        document_type: 'credit_note',
        store_id: null,
        establishment_store_ids: [11, 12],
        establishments: [{ store_name: 'Tienda Norte' }, { store_name: 'Tienda Sur' }],
      } as unknown as OrgResolutionRow;
      cmp.rows.set([shared]);

      const notice = 'Compartida por: Tienda Norte, Tienda Sur — crea una numeración por tienda';
      expect((cmp.filteredRows()[0] as any).store_label).toBe(notice);

      cmp.openEditModal(shared);
      expect(cmp.editingSharedNotice()).toBe(notice);
      cmp.resolutionForm.patchValue({ valid_to: '2027-06-30' });
      cmp.submitResolution();
      // Editar la vigencia no manda la tienda: el backend no la des-comparte.
      const payload = service.updateResolution.calls.mostRecent().args[1] as any;
      expect('store_id' in payload).toBeFalse();
    });

    it('P1-2 · una fila heredada sin tienda ni asignación se puede editar sin elegir tienda', () => {
      const { cmp, service } = setup();
      const orphan = {
        ...base,
        id: 6,
        prefix: 'FV',
        current_number: 40,
        store_id: null,
        establishment_store_ids: [],
      } as unknown as OrgResolutionRow;
      cmp.openEditModal(orphan);
      expect(cmp.resolutionForm.controls.store_id.hasError('required')).toBeFalse();
      cmp.resolutionForm.patchValue({ valid_to: '2027-06-30' });
      cmp.submitResolution();
      expect(service.updateResolution).toHaveBeenCalled();
      const payload = service.updateResolution.calls.mostRecent().args[1] as any;
      expect('store_id' in payload).toBeFalse();
    });

    describe('QUI-1141 · renovación', () => {
      const exhausted = {
        ...base,
        id: 7,
        prefix: 'FE',
        current_number: 1000,
        store_id: 11,
        establishment_store_ids: [11],
        establishments: [{ store_name: 'Tienda Norte' }],
      };

      it('al crear propone la resolución agotada y su misma tienda; el alta la envía', () => {
        const { cmp, service } = setup();
        service.createResolution.and.returnValue(of({ success: true, data: {} } as any));
        cmp.rows.set([exhausted] as unknown as OrgResolutionRow[]);
        cmp.openCreateModal();

        expect(cmp.showRenewalField()).toBeTrue();
        expect(cmp.replacesControl.value).toBe(7);
        expect(cmp.resolutionForm.controls.store_id.value).toBe(11);

        cmp.resolutionForm.patchValue({
          resolution_number: '18764000009999',
          prefix: 'FE2',
          range_from: 1,
          range_to: 5000,
          resolution_date: '2026-12-01',
          valid_from: '2026-12-01',
          valid_to: '2028-12-01',
        });
        cmp.submitResolution();
        const payload = service.createResolution.calls.mostRecent().args[0] as any;
        expect(payload.store_id).toBe(11);
      });

      it('elegir «Ninguna» deja la resolución nueva sin tienda', () => {
        const { cmp } = setup();
        cmp.rows.set([exhausted] as unknown as OrgResolutionRow[]);
        cmp.openCreateModal();
        cmp.replacesControl.setValue(0);
        expect(cmp.resolutionForm.controls.store_id.value).toBeNull();
      });

      it('una resolución vigente no se propone sola', () => {
        const { cmp } = setup();
        cmp.rows.set([
          { ...exhausted, current_number: 10, valid_to: '2099-01-01T00:00:00.000Z' },
        ] as unknown as OrgResolutionRow[]);
        cmp.openCreateModal();
        expect(cmp.showRenewalField()).toBeTrue();
        expect(cmp.replacesControl.value).toBe(0);
        expect(cmp.resolutionForm.controls.store_id.value).toBeNull();
      });

      it('al editar no se ofrece reemplazo ni se toca la tienda', () => {
        const { cmp } = setup();
        cmp.rows.set([exhausted] as unknown as OrgResolutionRow[]);
        cmp.openEditModal({ ...exhausted, id: 8, prefix: 'TB', current_number: 0, store_id: 12, establishment_store_ids: [12] } as unknown as OrgResolutionRow);
        expect(cmp.showRenewalField()).toBeFalse();
        expect(cmp.resolutionForm.controls.store_id.value).toBe(12);
      });

      it('el enlace del bloqueo manda sobre la renovación propuesta', () => {
        const { cmp } = setup();
        cmp.rows.set([exhausted] as unknown as OrgResolutionRow[]);
        cmp.openCreateFromLink('sales_invoice', '13');
        expect(cmp.replacesControl.value).toBe(0);
        expect(cmp.resolutionForm.controls.store_id.value).toBe(13);
      });

      it('cambiar el tipo en el alta conserva la tienda marcada a mano', () => {
        const { cmp } = setup();
        cmp.rows.set([exhausted] as unknown as OrgResolutionRow[]);
        cmp.openCreateModal();
        cmp.resolutionForm.controls.store_id.setValue(13);
        cmp.resolutionForm.controls.store_id.markAsDirty();

        cmp.resolutionForm.controls.document_type.setValue('pos_equivalent_document');
        cmp.resolutionForm.controls.document_type.setValue('sales_invoice');

        expect(cmp.resolutionForm.controls.store_id.value).toBe(13);
        expect(cmp.replacesControl.value).toBe(0);
      });
    });

    it('P1-2 · el enlace del bloqueo abre el alta de una resolución nueva con la tienda marcada', () => {
      const { cmp, service } = setup();
      cmp.openCreateFromLink('sales_invoice', '12');

      expect(cmp.resolutionModalOpen()).toBeTrue();
      expect(cmp.editingResolution()).toBeNull();
      expect(cmp.resolutionForm.controls.document_type.value).toBe('sales_invoice');
      expect(cmp.resolutionForm.controls.store_id.value).toBe(12);
      expect(service.updateResolution).not.toHaveBeenCalled();
    });

    it('P1-2 · al llegar con ?create=…&establishment_store_id=… abre el alta y limpia la URL', () => {
      configure();
      TestBed.overrideProvider(ActivatedRoute, {
        useValue: {
          queryParamMap: of(
            convertToParamMap({ create: 'sales_invoice', establishment_store_id: '12' }),
          ),
        },
      });
      const router = TestBed.inject(Router);
      const navigate = spyOn(router, 'navigate').and.returnValue(Promise.resolve(true));
      const cmp = TestBed.runInInjectionContext(() => new OrgInvoiceResolutionsComponent());

      expect(cmp.resolutionModalOpen()).toBeTrue();
      expect(cmp.resolutionForm.controls.store_id.value).toBe(12);
      expect(navigate.calls.mostRecent().args[1]).toEqual(
        jasmine.objectContaining({
          queryParams: { create: null, establishment_store_id: null },
          replaceUrl: true,
        }),
      );
    });

    it('QUI-1451 · con ?edit=… abre la numeración que ya existe con la tienda elegida', () => {
      configure();
      TestBed.overrideProvider(ActivatedRoute, {
        useValue: {
          queryParamMap: of(
            convertToParamMap({ edit: '8', establishment_store_id: '12' }),
          ),
        },
      });
      const service = TestBed.inject(OrgInvoicingService) as jasmine.SpyObj<OrgInvoicingService>;
      const row = { ...base, id: 8, prefix: 'NTE', current_number: 0, store_id: null };
      service.getResolutions.and.returnValue(of({ success: true, data: [row] } as any));
      const cmp = TestBed.runInInjectionContext(() => new OrgInvoiceResolutionsComponent());

      expect(cmp.resolutionModalOpen()).toBeTrue();
      expect(cmp.editingResolution()?.id).toBe(8);
      expect(cmp.resolutionForm.controls.store_id.value).toBe(12);
      cmp.submitResolution();
      const [id, payload] = service.updateResolution.calls.mostRecent().args as [number, any];
      expect(id).toBe(8);
      expect(payload.store_id).toBe(12);
    });

    it('F-03 · ofrece documento soporte, notas de ajuste y POS, y el acceso rápido respeta el tipo', () => {
      const { cmp } = setup();
      const values = cmp.documentTypeOptions().map((o) => o.value);
      expect(values).toEqual(
        jasmine.arrayContaining([
          'sales_invoice',
          'credit_note',
          'debit_note',
          'support_document',
          'support_adjustment_note',
          'pos_equivalent_document',
          'equivalent_adjustment_note',
        ]),
      );
      expect(values).not.toContain('payroll' as any);
      cmp.openCreateModalForType('support_document');
      expect(cmp.resolutionForm.controls.document_type.value).toBe('support_document');
      cmp.openCreateModalForType('pos_equivalent_document');
      expect(cmp.selectedType()).toBe('pos_equivalent_document');
    });

    it('las series de notas también exigen una tienda', () => {
      const { cmp } = setup();
      cmp.openCreateModalForType('credit_note');
      expect(cmp.resolutionForm.controls.store_id.hasError('required')).toBeTrue();
    });

    it('QUI-1431: al cambiar de tienda vuelve el prefijo por defecto, salvo el escrito a mano', () => {
      const { cmp } = setup();
      cmp.openCreateModalForType('credit_note');
      const { store_id, prefix } = cmp.resolutionForm.controls;
      store_id.setValue(11);
      cmp.onNotePrefixTaken({ prefix: 'NCVS', suggestedPrefix: 'NC3U' });
      expect(prefix.value).toBe('NC3U');

      store_id.setValue(12);
      expect(prefix.value).toBe('NCVS');

      prefix.setValue('NCAB');
      store_id.setValue(11);
      expect(prefix.value).toBe('NCAB');
    });
  });

  describe('P2-2 · tienda elegida en el selector', () => {
    function lastQuery(scope: 'ORGANIZATION' | 'STORE') {
      configure(scope);
      const cmp = TestBed.runInInjectionContext(() => new OrgInvoiceResolutionsComponent());
      const service = TestBed.inject(OrgInvoicingService) as jasmine.SpyObj<OrgInvoicingService>;
      cmp.selectedStoreId.set(11);
      (cmp as unknown as { loadData(): void }).loadData();
      return service.getResolutions.calls.mostRecent().args[0];
    }

    it('ORGANIZATION: filtra por las resoluciones asignadas a esa tienda, no por store_id (siempre null)', () => {
      expect(lastQuery('ORGANIZATION')).toEqual({ establishment_store_id: 11 });
    });

    it('STORE: conserva el filtro por store_id de la tienda', () => {
      expect(lastQuery('STORE')).toEqual({ store_id: 11 });
    });
  });
});
