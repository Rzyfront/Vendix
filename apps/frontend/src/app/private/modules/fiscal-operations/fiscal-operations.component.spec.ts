import { TestBed, ComponentFixture } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { HttpErrorResponse } from '@angular/common/http';
import { of, throwError } from 'rxjs';

import { FiscalOperationsComponent } from './fiscal-operations.component';
import { FiscalOperationsService } from './services/fiscal-operations.service';
import { CurrencyFormatService } from '../../../shared/pipes/currency/currency.pipe';
import { ToastService } from '../../../shared/components/toast/toast.service';
import { ERROR_MESSAGES } from '../../../core/utils/error-messages';
import { OrganizationStoresService } from '../organization/stores/services/organization-stores.service';

/**
 * FQ2 (RQ2.9 · O-04) — generar obligaciones: el mensaje real del servidor con
 * su acción, nunca el texto fijo «No se pudieron generar las obligaciones».
 */
describe('FiscalOperationsComponent — errores de operación (FQ2 · O-04)', () => {
  let fixture: ComponentFixture<FiscalOperationsComponent>;
  let service: jasmine.SpyObj<FiscalOperationsService>;
  let toast: ToastService;

  const emptyList = of({ success: true, data: [], meta: { total: 0 } });

  function setup(
    scope: 'store' | 'organization' = 'store',
    tab: 'obligations' | 'declarations' = 'obligations',
  ) {
    service = jasmine.createSpyObj<FiscalOperationsService>('FiscalOperationsService', [
      'getOverview',
      'listObligations',
      'listDeclarations',
      'listCloseSessions',
      'listEvidence',
      'listHistory',
      'generateObligations',
      'createDeclarationDraft',
      'recalculateDeclaration',
      'voidDeclaration',
      'approveDeclaration',
      'getDeclarationLines',
      'attachObligationEvidence',
      'updateObligationStatus',
    ]);
    service.getOverview.and.returnValue(of({ success: true, data: {} }) as never);
    service.listObligations.and.returnValue(emptyList as never);
    service.listDeclarations.and.returnValue(emptyList as never);
    service.listCloseSessions.and.returnValue(emptyList as never);
    service.listEvidence.and.returnValue(emptyList as never);
    service.listHistory.and.returnValue(emptyList as never);

    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: FiscalOperationsService, useValue: service },
        {
          provide: OrganizationStoresService,
          useValue: {
            getAllStores: () => of([{ id: 7, name: 'Sede Norte' }]),
          },
        },
        {
          provide: CurrencyFormatService,
          useValue: { loadCurrency: () => undefined, format: (v: unknown) => String(v) },
        },
        {
          provide: ActivatedRoute,
          useValue: {
            data: of({ tab }),
            queryParamMap: of(convertToParamMap({})),
            pathFromRoot: [{ snapshot: { data: { fiscalApiScope: scope } } }],
          },
        },
      ],
    });
    toast = TestBed.inject(ToastService);
    fixture = TestBed.createComponent(FiscalOperationsComponent);
    fixture.detectChanges();
  }

  function banner(): HTMLElement | null {
    return (fixture.nativeElement as HTMLElement).querySelector('app-alert-banner');
  }

  it('un 409 con código muestra el texto del código y su acción en el banner', async () => {
    setup();
    service.generateObligations.and.returnValue(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 409,
            error: {
              statusCode: 409,
              error_code: 'TAX_MANAGED_BY_ORGANIZATION_001',
              message: 'Conflict',
              details: {
                suggested_action: { label: 'Ir a la organización', route: '/admin/taxes' },
              },
            },
          }),
      ),
    );

    fixture.componentInstance.generateCurrentMonthObligations();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const el = banner();
    expect(el).not.toBeNull();
    expect(el!.textContent).toContain(ERROR_MESSAGES['TAX_MANAGED_BY_ORGANIZATION_001']);
    expect(el!.textContent).not.toContain('No se pudieron generar las obligaciones');
    const link = el!.querySelector('a') as HTMLAnchorElement;
    expect(link.textContent).toContain('Ir a la organización');
    expect(toast.toasts()[0].description).toContain(
      ERROR_MESSAGES['TAX_MANAGED_BY_ORGANIZATION_001'],
    );
  });

  it('un error sin nada presentable conserva el texto fijo de la acción', async () => {
    setup();
    service.generateObligations.and.returnValue(
      throwError(() => new HttpErrorResponse({ status: 400, error: { message: 'Bad Request' } })),
    );

    fixture.componentInstance.generateCurrentMonthObligations();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(banner()!.textContent).toContain('No se pudieron generar las obligaciones');
  });

  it('un 500 muestra el número de soporte en el toast, que no se cierra solo', async () => {
    setup();
    service.generateObligations.and.returnValue(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 500,
            error: { statusCode: 500, error_code: 'SYS_INTERNAL_001', request_id: 'req-42' },
          }),
      ),
    );

    fixture.componentInstance.generateCurrentMonthObligations();
    fixture.detectChanges();
    await fixture.whenStable();

    const shown = toast.toasts()[0];
    expect(shown.description).toContain('req-42');
    expect(shown.duration).toBe(0);
  });

  it('una carga fallida muestra el mensaje real y nunca «Sin datos»', async () => {
    setup();
    service.listObligations.and.returnValue(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 409,
            error: { statusCode: 409, error_code: 'SYS_IN_USE_001' },
          }),
      ),
    );
    fixture.componentInstance.reloadCurrentTab();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(banner()!.textContent).toContain(ERROR_MESSAGES['SYS_IN_USE_001']);
  });

  // --- FQ4 · RQ4.1 / RQ4.2 / RQ4.5 -----------------------------------------

  const html = () => (fixture.nativeElement as HTMLElement).textContent ?? '';

  async function settle() {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  it('sin periodicidad muestra el punto bloqueante con su acción y ningún toast verde', async () => {
    setup();
    service.generateObligations.and.returnValue(
      of({
        success: true,
        data: {
          can_proceed: false,
          items: [
            {
              key: 'vat_periodicity',
              label: 'Periodicidad del IVA',
              status: 'blocking',
              detail: 'Configura la periodicidad del IVA',
              action: {
                label: 'Configurar en Identidad fiscal',
                route: '/admin/fiscal/identity',
              },
            },
          ],
          obligations: [],
          created_count: 0,
          message: null,
        },
      }) as never,
    );

    fixture.componentInstance.generateCurrentMonthObligations();
    await settle();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('[data-testid="generation-result"]')).not.toBeNull();
    expect(html()).toContain('Configura la periodicidad del IVA');
    const link = el.querySelector(
      '[data-testid="preflight-item"] a',
    ) as HTMLAnchorElement;
    expect(link.textContent).toContain('Configurar en Identidad fiscal');
    expect(toast.toasts().some((t) => t.variant === 'success')).toBeFalse();
  });

  it('cero obligaciones creadas lo dice y no muestra un toast de éxito', async () => {
    setup();
    service.generateObligations.and.returnValue(
      of({
        success: true,
        data: {
          can_proceed: true,
          items: [],
          obligations: [],
          created_count: 0,
          message: 'No hay obligaciones nuevas para diciembre de 2026',
        },
      }) as never,
    );

    fixture.componentInstance.generateCurrentMonthObligations();
    await settle();

    expect(html()).toContain('No hay obligaciones nuevas para diciembre de 2026');
    expect(toast.toasts().some((t) => t.variant === 'success')).toBeFalse();
  });

  it('las obligaciones se crean con aviso de cuántas y las advertencias quedan visibles', async () => {
    setup();
    service.generateObligations.and.returnValue(
      of({
        success: true,
        data: {
          can_proceed: true,
          items: [
            {
              key: 'simple_notice',
              label: 'Régimen Simple',
              status: 'warning',
              detail:
                'Las obligaciones del Régimen Simple aún no se calculan automáticamente',
            },
          ],
          obligations: [],
          created_count: 2,
          message: null,
        },
      }) as never,
    );

    fixture.componentInstance.generateCurrentMonthObligations();
    await settle();

    expect(html()).toContain('Se crearon 2 obligaciones');
    expect(html()).toContain('aún no se calculan automáticamente');
  });

  it('etiquetas en español: estados, tipos nuevos, fecha estimada y razón de bloqueo sin prefijo interno', () => {
    setup();
    const c = fixture.componentInstance;
    expect(c.statusLabel('voided')).toBe('Anulada');
    expect(c.statusLabel('cancelled')).toBe('Cancelada');
    expect(c.typeLabel('inc_return')).not.toBe('inc_return');
    expect(c.typeLabel('income_tax_return')).toBe('Declaración de renta');
    expect(c.typeLabel('simple_advance_payment')).toBe(
      'Anticipo bimestral del Régimen Simple',
    );
    expect(c.typeLabel('simple_annual_return')).toBe(
      'Declaración anual del Régimen Simple',
    );
    expect(c.declarationLabel('inc')).toBe('INC');
    expect(c.evidenceLabel('manual_support')).toBe('Soporte manual');
    expect(c.eventLabel('fiscal.declaration.voided')).toBe('Declaración anulada');

    const base = {
      id: 1,
      type: 'vat_return',
      status: 'pending',
      period_year: 2027,
      period_start: '',
      period_end: '',
      currency: 'COP',
    };
    expect(
      c.dueDateLabel({ ...base, due_date: '2027-03-10', due_date_verified: false }),
    ).toContain('Fecha estimada');
    expect(
      c.dueDateLabel({
        ...base,
        due_date: null,
        due_date_source: 'El vencimiento del ICA lo fija tu municipio',
      }),
    ).toBe('El vencimiento del ICA lo fija tu municipio');
    expect(
      c.obligationDetail({
        ...base,
        status: 'blocked',
        due_date: null,
        blocking_reason: '[CALENDAR_UNVERIFIED] Aún no tenemos el calendario de 2028',
      }),
    ).toBe('Aún no tenemos el calendario de 2028');
  });

  it('Declaraciones permite crear INC, ReteIVA y ReteICA', async () => {
    setup('store', 'declarations');
    service.createDeclarationDraft.and.returnValue(of({ success: true, data: {} }) as never);
    await settle();

    const labels = Array.from(
      (fixture.nativeElement as HTMLElement).querySelectorAll('app-button'),
    ).map((b) => b.textContent?.trim());
    expect(labels).toEqual(jasmine.arrayContaining(['INC', 'ReteIVA', 'ReteICA']));

    fixture.componentInstance.createDraft('inc');
    expect(service.createDeclarationDraft).toHaveBeenCalledWith(
      'store',
      jasmine.objectContaining({ declaration_type: 'inc' }),
    );
  });

  describe('advertencia de facturas recibidas sin calificar (TQ4.3 · paso 5)', () => {
    const draftWithWarning = {
      id: 31,
      declaration_type: 'vat',
      status: 'ready',
      period_year: 2026,
      period_month: 3,
      period_start: '2026-03-01',
      period_end: '2026-03-31',
      validation_summary: {
        errors: [],
        warnings: [
          {
            code: 'RECEIVED_VAT_QUALIFICATION_PENDING',
            message: '2 facturas recibidas quedaron fuera porque no están calificadas',
            items: [
              { document_number: 'FE-100', supplier_name: 'Proveedor Sur', supplier_nit: '900111111' },
              { document_number: 'FE-200', supplier_name: 'Proveedor Norte', supplier_nit: '900222222' },
            ],
          },
        ],
      },
    };
    const expectedItems = [
      'Factura FE-100 · Proveedor Sur · NIT 900111111',
      'Factura FE-200 · Proveedor Norte · NIT 900222222',
    ];
    const itemsIn = (root: Element | null) =>
      Array.from(root?.querySelectorAll('.declaration-warning-items li') ?? []).map((li) =>
        li.textContent?.trim(),
      );

    it('el detalle del borrador muestra la advertencia y la lista por número y proveedor, sin ids', async () => {
      setup('store', 'declarations');
      service.getDeclarationLines.and.returnValue(of({ success: true, data: [] }) as never);
      await settle();

      fixture.componentInstance.loadDeclarationLines(draftWithWarning as never);
      await settle();

      const root = fixture.nativeElement as HTMLElement;
      expect(root.textContent).toContain(
        '2 facturas recibidas quedaron fuera porque no están calificadas',
      );
      expect(itemsIn(root)).toEqual(expectedItems);
      expect(root.textContent).not.toContain('RECEIVED_VAT_QUALIFICATION_PENDING');
    });

    it('Aprobar con advertencias las muestra antes y solo aprueba al confirmar', async () => {
      setup('store', 'declarations');
      service.approveDeclaration.and.returnValue(of({ success: true, data: {} }) as never);
      await settle();
      const component = fixture.componentInstance;

      component.approveDeclaration(draftWithWarning as never);
      await settle();
      expect(service.approveDeclaration).not.toHaveBeenCalled();
      expect(component.approvalModalOpen()).toBe(true);
      expect(itemsIn(fixture.nativeElement as HTMLElement)).toEqual(expectedItems);

      component.confirmApproveDeclaration();
      expect(service.approveDeclaration).toHaveBeenCalledWith('store', 31);
      expect(component.approvalModalOpen()).toBe(false);
    });

    it('Aprobar sin advertencias aprueba directo, como antes', async () => {
      setup('store', 'declarations');
      service.approveDeclaration.and.returnValue(of({ success: true, data: {} }) as never);
      await settle();

      fixture.componentInstance.approveDeclaration({
        ...draftWithWarning,
        validation_summary: { errors: [], warnings: [] },
      } as never);
      expect(service.approveDeclaration).toHaveBeenCalledWith('store', 31);
      expect(fixture.componentInstance.approvalModalOpen()).toBe(false);
    });
  });

  it('Presentar sin radicado ni archivo no envía nada y lo pide', async () => {
    setup();
    fixture.componentInstance.submitObligation({ id: 5 } as never);
    fixture.componentInstance.confirmAction();

    expect(service.attachObligationEvidence).not.toHaveBeenCalled();
    expect(fixture.componentInstance.actionModalError()).toContain('radicado');
  });

  it('Presentar con radicado adjunta la evidencia con el radicado y presenta', async () => {
    setup();
    service.attachObligationEvidence.and.returnValue(
      of({ success: true, data: { id: 99 } }) as never,
    );
    service.updateObligationStatus.and.returnValue(of({ success: true, data: {} }) as never);

    fixture.componentInstance.submitObligation({ id: 5 } as never);
    fixture.componentInstance.actionFilingNumber.set('12345678');
    fixture.componentInstance.confirmAction();

    expect(service.attachObligationEvidence).toHaveBeenCalledWith(
      'store',
      5,
      jasmine.objectContaining({
        metadata: jasmine.objectContaining({ filing_number: '12345678' }),
      }),
    );
    expect(service.updateObligationStatus).toHaveBeenCalledWith(
      'store',
      5,
      'submitted',
      jasmine.objectContaining({ evidence_id: 99 }),
    );
  });

  it('FISCAL_STORE_REQUIRED_001 en la organización muestra el mensaje y pone el foco en el selector de tienda', async () => {
    setup('organization');
    await settle();
    service.generateObligations.and.returnValue(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 422,
            error: {
              statusCode: 422,
              error_code: 'FISCAL_STORE_REQUIRED_001',
              details: { field: 'store_id' },
            },
          }),
      ),
    );

    fixture.componentInstance.generateCurrentMonthObligations();
    await settle();

    expect(banner()!.textContent).toContain(ERROR_MESSAGES['FISCAL_STORE_REQUIRED_001']);
    const host = (fixture.nativeElement as HTMLElement).querySelector(
      '[data-testid="store-selector"]',
    ) as HTMLElement;
    expect(host).not.toBeNull();
    expect(host.contains(document.activeElement)).toBeTrue();
  });
});
