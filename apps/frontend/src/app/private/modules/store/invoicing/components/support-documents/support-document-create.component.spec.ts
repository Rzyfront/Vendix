import { Component, input, output, provideZonelessChangeDetection } from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { By } from '@angular/platform-browser';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Subject, of, throwError } from 'rxjs';

import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { SupportDocumentAiPanelComponent } from '../../../../../../shared/components/support-document-assist/support-document-ai-panel.component';
import { SupportDocumentCreateComponent } from './support-document-create.component';
import { SupportDocumentService } from '../../services/support-document.service';
import { SuppliersService } from '../../../inventory/services/suppliers.service';
import { SupplierFormModalComponent } from '../../../inventory/suppliers/components/supplier-form-modal.component';
import {
  SupportDocumentScanService,
  type SupportDocumentScanResult,
} from '../../../../../../shared/components/support-document-assist/support-document-scan.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import type {
  PurchaseOrderSupportDraft,
  SupportClosedDeclaration,
  SupportDocumentDetail,
  SupportFormOptions,
  SupportMissingField,
} from '../../interfaces/support-document.interface';

/** Stand-in for the supplier form modal: only the inputs/outputs the host binds. */
@Component({ selector: 'app-supplier-form-modal', standalone: true, template: '' })
class SupplierFormModalStub {
  readonly isOpen = input(false);
  readonly supplier = input<unknown>(null);
  readonly prefill = input<unknown>(null);
  readonly isSubmitting = input(false);
  readonly isOpenChange = output<boolean>();
  readonly cancel = output<void>();
  readonly save = output<unknown>();
}

describe('SupportDocumentCreateComponent — OC mode (QUI-684)', () => {
  const draftFixture = (
    overrides: Partial<PurchaseOrderSupportDraft> = {},
  ): PurchaseOrderSupportDraft => ({
    purchase_order: {
      id: 9,
      order_number: 'OC-9',
      status: 'received',
      supplier_id: 5,
      total_amount: 119000,
      has_supplier_invoice: false,
      supplier_invoice_number: null,
      supplier_invoice_date: null,
      invoice_attachments_count: 0,
    },
    active_document: null,
    supplier: {
      id: 5,
      name: 'Proveedor No Obligado SAS',
      document_type: '13',
      tax_id: '123456789',
      verification_digit: null,
      address_line1: 'Calle 1',
      city: 'Bogotá',
      municipality_code: '11001',
    },
    draft: {
      supplier_id: 5,
      issue_date: '2026-11-17',
      due_date: null,
      payment_form: '1',
      notes: 'Compra OC-9',
      withholding_amount: 0,
      items: [
        {
          description: 'Cemento gris',
          quantity: 10,
          unit_price: 10000,
          discount_amount: 0,
          tax_amount: 19000,
          // Shape the backend draft really returns for a taxed OC line.
          taxes: [
            { tax_name: 'IVA', tax_rate: 19, tax_type: 'iva', taxable_amount: 100000, tax_amount: 19000 },
          ],
          is_inclusive: false,
        },
      ],
    },
    missing: [],
    can_emit: true,
    ...overrides,
  });

  const formOptions: SupportFormOptions = {
    auto_emit: false,
    accounts: [{ code: '513595', name: 'Otros servicios' }],
    withholding_concepts: [
      { id: 7, name: 'Servicios', withholding_type: 'retefuente', rate: 0.04, min_base: 0 },
    ],
  };

  let service: {
    getPurchaseOrderDraft: jasmine.Spy;
    createFromPurchaseOrder: jasmine.Spy;
    create: jasmine.Spy;
    update: jasmine.Spy;
    uploadAttachment: jasmine.Spy;
    getFormOptions: jasmine.Spy;
    getSupplierReadiness: jasmine.Spy;
    getClosedDeclarations: jasmine.Spy;
    getById: jasmine.Spy;
  };
  let suppliers: {
    getSuppliers: jasmine.Spy;
    getSupplierById: jasmine.Spy;
    updateSupplier: jasmine.Spy;
    createSupplier: jasmine.Spy;
  };

  let canCreateSuppliers = true;
  let pendingScan: Subject<SupportDocumentScanResult> | null = null;

  const setup = (
    draft: PurchaseOrderSupportDraft | null,
    purchaseOrderId: number | null = 9,
    manual: {
      options?: Partial<SupportFormOptions>;
      missing?: SupportMissingField[];
      closed?: SupportClosedDeclaration[];
      inputs?: Record<string, unknown>;
    } = {},
  ): ComponentFixture<SupportDocumentCreateComponent> => {
    service = {
      getPurchaseOrderDraft: jasmine
        .createSpy('getPurchaseOrderDraft')
        .and.returnValue(of({ success: true, data: draft })),
      createFromPurchaseOrder: jasmine
        .createSpy('createFromPurchaseOrder')
        .and.returnValue(
          of({ success: true, data: { id: 1, emission: { attempted: true, success: true, status: 'accepted' } } }),
        ),
      create: jasmine.createSpy('create').and.returnValue(of({ success: true, data: { id: 2 } })),
      update: jasmine.createSpy('update').and.returnValue(of({ success: true, data: { id: 30 } })),
      uploadAttachment: jasmine.createSpy('uploadAttachment').and.returnValue(of({ success: true })),
      getFormOptions: jasmine
        .createSpy('getFormOptions')
        .and.returnValue(of({ success: true, data: { ...formOptions, ...manual.options } })),
      getById: jasmine.createSpy('getById').and.returnValue(of({ success: true, data: null })),
      getSupplierReadiness: jasmine
        .createSpy('getSupplierReadiness')
        .and.returnValue(
          of({ success: true, data: { ready: !manual.missing, missing: manual.missing ?? [] } }),
        ),
      getClosedDeclarations: jasmine
        .createSpy('getClosedDeclarations')
        .and.returnValue(of({ success: true, data: manual.closed ?? [] })),
    };
    suppliers = {
      getSuppliers: jasmine.createSpy('getSuppliers').and.returnValue(of({ data: [] })),
      getSupplierById: jasmine.createSpy('getSupplierById').and.returnValue(of({ data: { id: 5 } })),
      updateSupplier: jasmine.createSpy('updateSupplier').and.returnValue(of({ data: { id: 5 } })),
      createSupplier: jasmine
        .createSpy('createSupplier')
        .and.returnValue(of({ data: { id: 44, name: 'Juana Pérez', tax_id: '1020304050' } })),
    };

    TestBed.configureTestingModule({
      imports: [SupportDocumentCreateComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: SupportDocumentService, useValue: service },
        { provide: SuppliersService, useValue: suppliers },
        {
          provide: AuthFacade,
          useValue: { hasPermission: () => canCreateSuppliers },
        },
        { provide: SupportDocumentScanService, useValue: { resume: () => pendingScan, forget: () => undefined } },
        {
          provide: ToastService,
          useValue: {
            success: jasmine.createSpy('success'),
            error: jasmine.createSpy('error'),
            warning: jasmine.createSpy('warning'),
          },
        },
        {
          provide: CurrencyFormatService,
          useValue: {
            loadCurrency: () => undefined,
            currencyFormatStyle: () => 'dot_comma',
            currencyDecimals: () => 0,
            format: (v: number) => `$${Math.round(v)}`,
          },
        },
      ],
    });
    TestBed.overrideComponent(SupportDocumentCreateComponent, {
      remove: { imports: [SupplierFormModalComponent] },
      add: { imports: [SupplierFormModalStub] },
    });
    const fixture = TestBed.createComponent(SupportDocumentCreateComponent);
    fixture.componentRef.setInput('purchaseOrderId', purchaseOrderId);
    for (const [name, value] of Object.entries(manual.inputs ?? {})) {
      fixture.componentRef.setInput(name, value);
    }
    fixture.componentRef.setInput('isOpen', true);
    fixture.detectChanges();
    fixture.detectChanges();
    return fixture;
  };

  const text = (f: ComponentFixture<unknown>): string =>
    (f.nativeElement as HTMLElement).textContent ?? '';

  const missing = (
    code: string,
    target: SupportMissingField['target'],
    label: string,
    field = '',
  ): SupportMissingField => ({ code, field, label, target });

  it('prefills the locked supplier, items, dates and payment form from the draft', () => {
    const f = setup(draftFixture());
    const c = f.componentInstance;

    expect(service.getPurchaseOrderDraft).toHaveBeenCalledOnceWith(9);
    expect(suppliers.getSuppliers).not.toHaveBeenCalled();
    expect(text(f)).toContain('Proveedor No Obligado SAS');
    expect(text(f)).toContain('123456789');
    expect((f.nativeElement as HTMLElement).querySelector('app-selector[formcontrolname="supplier_id"]')).toBeNull();
    expect(c.form.value.supplier_id).toBe(5);
    expect(c.form.value.issue_date).toBe('2026-11-17');
    expect(c.form.value.payment_form).toBe('1');
    expect(c.itemsArray.length).toBe(1);
    expect(c.itemsArray.at(0).value.description).toBe('Cemento gris');
    expect(text(f)).toContain('Total de la orden de compra');
    expect(c.submitDisabled()).toBeFalse();
  });

  it('shows the informative notice only when the order has a supplier invoice', () => {
    const without = setup(draftFixture());
    expect(text(without)).not.toContain('ya tiene una factura de compra adjunta');
    TestBed.resetTestingModule();

    const base = draftFixture();
    const withInvoice = setup(
      draftFixture({
        purchase_order: {
          ...base.purchase_order,
          has_supplier_invoice: true,
          supplier_invoice_number: 'FC-77',
        },
      }),
    );
    expect(text(withInvoice)).toContain(
      'Esta orden ya tiene una factura de compra adjunta (N° FC-77). Si el proveedor ya te facturó, normalmente no necesitas documento soporte; la decisión es tuya.',
    );
    // Informative: it must not block emission.
    expect(withInvoice.componentInstance.submitDisabled()).toBeFalse();
  });

  it('lists the missing data and blocks submit; review items unblock once fixed in the form', () => {
    const base = draftFixture();
    const f = setup(
      draftFixture({
        // The server flags the line because the OC line really has no description.
        draft: { ...base.draft, items: [{ ...base.draft.items[0], description: '' }] },
        missing: [
          missing('SUPPLIER_MUNICIPALITY_REQUIRED', 'supplier', 'Falta el municipio del proveedor'),
          missing('ITEM_DESCRIPTION_REQUIRED', 'review', 'Falta la descripción del ítem 1', 'items[0].description'),
        ],
        can_emit: false,
      }),
    );
    const c = f.componentInstance;

    expect(text(f)).toContain('Falta el municipio del proveedor');
    expect(text(f)).toContain('Falta la descripción del ítem 1');
    expect(text(f)).toContain('Completar en el proveedor');
    expect(c.submitDisabled()).toBeTrue();

    c.itemsArray.at(0).get('description')?.setValue('Cemento gris 50kg');
    f.detectChanges();
    expect(c.effectiveMissing().map((m) => m.code)).toEqual(['SUPPLIER_MUNICIPALITY_REQUIRED']);
    // The supplier item still blocks.
    expect(c.submitDisabled()).toBeTrue();
  });

  it('blocks submit and offers the active document when the order already has one', () => {
    const f = setup(
      draftFixture({
        active_document: { id: 31, invoice_number: 'DS-31', status: 'accepted' },
        can_emit: false,
      }),
    );
    expect(text(f)).toContain('Esta orden ya tiene el documento soporte N° DS-31 vigente');
    expect(text(f)).toContain('Ver documento');
    expect(f.componentInstance.submitDisabled()).toBeTrue();

    const viewed: number[] = [];
    f.componentInstance.viewDocument.subscribe((id) => viewed.push(id));
    f.componentInstance.viewActiveDocument(31);
    expect(viewed).toEqual([31]);
  });

  it('submits with emit_immediately and a client_request_id stable for the whole open', () => {
    const f = setup(draftFixture());
    const c = f.componentInstance;
    const created: unknown[] = [];
    c.created.subscribe((r) => created.push(r));

    c.onSubmit();

    expect(service.createFromPurchaseOrder).toHaveBeenCalledTimes(1);
    const [poId, dto] = service.createFromPurchaseOrder.calls.mostRecent().args;
    expect(poId).toBe(9);
    expect(dto.emit_immediately).toBeTrue();
    expect(dto.payment_form).toBe('1');
    expect(dto.client_request_id).toEqual(jasmine.any(String));
    // The server derives the quota from the rates: without `taxes` it rejects a
    // bare `tax_amount` (INVOICING_CALC_001) and no document is issued.
    expect(dto.items[0]).toEqual({
      description: 'Cemento gris',
      quantity: 10,
      unit_price: 10000,
      discount_amount: 0,
      taxes: [{ tax_name: 'IVA', tax_rate: 19, tax_type: 'iva' }],
      is_inclusive: false,
    });
    expect(created.length).toBe(1);
    expect(c.emissionResult()?.success).toBeTrue();
    f.detectChanges();
    expect(text(f)).toContain('aceptado por la DIAN');
  });

  it('a document only sent (not yet accepted) is not announced as accepted by the DIAN', () => {
    const f = setup(draftFixture());
    service.createFromPurchaseOrder.and.returnValue(
      of({ success: true, data: { id: 1, emission: { attempted: true, success: true, status: 'sent' } } }),
    );
    f.componentInstance.onSubmit();
    f.detectChanges();
    expect(text(f)).toContain('se envió a la DIAN');
    expect(text(f)).not.toContain('aceptado por la DIAN');
  });

  it('derives the read-only IVA from the order rates and follows quantity edits', () => {
    const f = setup(draftFixture());
    const c = f.componentInstance;
    const line = c.itemsArray.at(0);
    expect(line.get('tax_amount')?.value).toBe(19000);

    line.get('quantity')?.setValue(5);
    f.detectChanges();

    expect(line.get('tax_amount')?.value).toBe(9500);
    expect(c.documentTotal()).toBe(59500);
    const ivaInput = (f.nativeElement as HTMLElement).querySelector(
      'input[readonly]',
    ) as HTMLInputElement | null;
    expect(ivaInput).not.toBeNull();
    expect(text(f)).toContain('Según las tarifas de la OC');
  });

  it('a line without order rates is sent without tax', () => {
    const base = draftFixture();
    const f = setup(
      draftFixture({
        draft: {
          ...base.draft,
          items: [{ description: 'Flete', quantity: 1, unit_price: 8000, discount_amount: 0, tax_amount: 0 }],
        },
      }),
    );
    f.componentInstance.onSubmit();
    const [, dto] = service.createFromPurchaseOrder.calls.mostRecent().args;
    expect(dto.items[0]).toEqual({
      description: 'Flete',
      quantity: 1,
      unit_price: 8000,
      discount_amount: 0,
      tax_amount: 0,
    });
  });

  it('credit without a due date (or due before issue) is listed and blocks submit until fixed', () => {
    const base = draftFixture();
    const f = setup(
      draftFixture({
        draft: { ...base.draft, payment_form: '2', due_date: null },
        missing: [
          missing(
            'DUE_DATE_REQUIRED',
            'review',
            'La compra es a crédito y falta la fecha de vencimiento',
            'due_date',
          ),
        ],
        can_emit: false,
      }),
    );
    const c = f.componentInstance;
    expect(c.effectiveMissing().map((m) => m.code)).toEqual(['DUE_DATE_REQUIRED']);
    expect(text(f)).toContain('falta la fecha de vencimiento');
    expect(c.submitDisabled()).toBeTrue();

    c.form.controls['due_date'].setValue('2026-11-10');
    f.detectChanges();
    expect(c.effectiveMissing().map((m) => m.code)).toEqual(['DUE_DATE_BEFORE_ISSUE']);
    expect(c.submitDisabled()).toBeTrue();

    c.form.controls['due_date'].setValue('2026-12-01');
    f.detectChanges();
    expect(c.effectiveMissing()).toEqual([]);
    expect(c.submitDisabled()).toBeFalse();
  });

  it('switching a cash draft to credit asks for the due date', () => {
    const f = setup(draftFixture());
    const c = f.componentInstance;
    expect(c.submitDisabled()).toBeFalse();

    c.form.controls['payment_form'].setValue('2');
    f.detectChanges();

    expect(c.effectiveMissing().map((m) => m.code)).toEqual(['DUE_DATE_REQUIRED']);
    expect(c.submitDisabled()).toBeTrue();
  });

  it('no deja crear hasta saber si el documento se envía al guardarlo', () => {
    const f = setup(null, null);
    const c = f.componentInstance as unknown as {
      optionsLoading(): boolean;
      form: SupportDocumentCreateComponent['form'];
    };
    expect(c.optionsLoading()).toBeFalse();

    const pending = new Subject<unknown>();
    service.getFormOptions.and.returnValue(pending);
    c.form.controls['issue_date'].setValue('2026-12-01');
    f.detectChanges();
    expect(c.optionsLoading()).toBeTrue();
    expect(f.componentInstance.submitDisabled()).toBeTrue();

    pending.error(new Error('sin red'));
    expect(c.optionsLoading()).toBeFalse();
  });

  it('si no se supo si se envía solo, avisa que quedó guardado sin enviar', async () => {
    const f = setup(null, null);
    const toast = TestBed.inject(ToastService);
    const c = f.componentInstance as unknown as {
      formOptions: { set(value: SupportFormOptions | null): void };
      submitManual(): Promise<void>;
    };
    await c.submitManual();
    expect(toast.warning).not.toHaveBeenCalled();

    c.formOptions.set(null);
    await c.submitManual();
    expect(toast.warning).toHaveBeenCalledOnceWith(jasmine.stringContaining('sin enviar a la DIAN'));
  });

  it('el resultado del envío nombra la nota de ajuste y no afirma un rechazo', () => {
    const f = setup(null, null);
    const c = f.componentInstance;
    c.form.controls['invoice_type'].setValue('support_adjustment_note');
    c.emissionResult.set({
      attempted: true, success: true, status: 'accepted', error_code: null, message: null,
    });
    f.detectChanges();
    expect(text(f)).toContain('La nota de ajuste fue aceptada por la DIAN');

    c.emissionResult.set({
      attempted: true, success: false, status: null, error_code: null, message: 'Sin respuesta',
    });
    f.detectChanges();
    expect(text(f)).toContain('todavía no está aceptada por la DIAN: Sin respuesta');
  });

  it('reuses the same client_request_id when the user retries after an error', () => {
    const f = setup(draftFixture());
    const c = f.componentInstance;
    service.createFromPurchaseOrder.and.returnValue(
      throwError(() => new HttpErrorResponse({ status: 500, error: { message: 'x' } })),
    );
    c.onSubmit();
    c.onSubmit();
    const ids = service.createFromPurchaseOrder.calls.allArgs().map((a) => a[1].client_request_id);
    expect(ids.length).toBe(2);
    expect(ids[0]).toBe(ids[1]);
  });

  it('re-renders details.missing on a 422 INVOICING_SUPPORT_PO_001', () => {
    const f = setup(draftFixture());
    const c = f.componentInstance;
    service.createFromPurchaseOrder.and.returnValue(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 422,
            error: {
              success: false,
              error_code: 'INVOICING_SUPPORT_PO_001',
              message: 'missing',
              details: {
                missing: [
                  missing('SUPPLIER_ADDRESS_REQUIRED', 'supplier', 'Falta la dirección del proveedor'),
                ],
              },
            },
          }),
      ),
    );

    c.onSubmit();
    f.detectChanges();

    expect(c.submitting()).toBeFalse();
    expect(text(f)).toContain('Falta la dirección del proveedor');
    expect(c.submitDisabled()).toBeTrue();
  });

  it('shows the active-document message on a 409 INVOICING_SUPPORT_PO_002', () => {
    const f = setup(draftFixture());
    const c = f.componentInstance;
    service.createFromPurchaseOrder.and.returnValue(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 409,
            error: {
              success: false,
              error_code: 'INVOICING_SUPPORT_PO_002',
              message: 'active',
              details: { active_document: { id: 44, invoice_number: 'DS-44' } },
            },
          }),
      ),
    );

    c.onSubmit();
    f.detectChanges();

    expect(c.submitError()).toBe('Esta orden ya tiene el documento soporte N° DS-44 vigente.');
    expect(c.activeDocument()).toEqual({ id: 44, invoice_number: 'DS-44' });
    expect(c.submitDisabled()).toBeTrue();
  });

  it('generic mode (no purchase order) keeps loading suppliers and posting to the generic create', () => {
    const f = setup(null, null);
    const c = f.componentInstance;

    expect(service.getPurchaseOrderDraft).not.toHaveBeenCalled();
    expect(suppliers.getSuppliers).toHaveBeenCalled();
    expect(c.isPoMode()).toBeFalse();
    expect(text(f)).toContain('Tipo de documento');
    expect(text(f)).toContain('Forma de pago');
    expect(text(f)).toContain('Medio de pago');
    expect(text(f)).toContain('Si pagas honorarios o arriendo, revisa antes esa retención');

    c.form.patchValue({ supplier_id: 5 });
    c.addItem();
    c.itemsArray.at(0).patchValue({ description: 'Servicio', quantity: 1, unit_price: 1000 });
    c.onSubmit();

    expect(service.createFromPurchaseOrder).not.toHaveBeenCalled();
    expect(service.create).toHaveBeenCalledTimes(1);
    expect(service.create.calls.mostRecent().args[0].emit_immediately).toBeUndefined();
  });

  // ── Alta manual, corrección y nota de ajuste (QUI-1382) ──
  const flush = () => new Promise((resolve) => setTimeout(resolve));
  const fill = (c: SupportDocumentCreateComponent) => {
    c.form.patchValue({ supplier_id: 5 });
    c.addItem();
    c.itemsArray
      .at(0)
      .patchValue({ description: 'Servicio', quantity: 2, unit_price: 500, tax_rate: 19 });
  };

  it('dice qué le falta al proveedor, abre su ficha y no deja crear', () => {
    const f = setup(null, null, {
      missing: [
        {
          code: 'SUPPLIER_ADDRESS_REQUIRED',
          field: 'supplier.address_line1',
          label: 'El proveedor no tiene dirección',
          target: 'supplier',
        },
      ],
    });
    const c = f.componentInstance;
    fill(c);
    f.detectChanges();

    expect(text(f)).toContain('El proveedor no tiene dirección');
    expect(c.submitDisabled()).toBeTrue();
    c.completeSupplier();
    expect(suppliers.getSupplierById).toHaveBeenCalledWith(5);
    expect(c.supplierModalOpen()).toBeTrue();
  });

  it('calcula IVA, retención y neto, y envía los conceptos elegidos', () => {
    const f = setup(null, null);
    const c = f.componentInstance;
    fill(c);
    c.form.patchValue({ withholding_mode: 'choose', expense_account_code: '513595' });
    c.form.patchValue({ withholding_pick: 7 });

    expect(c.totals()).toEqual({ subtotal: 1000, tax: 190, total: 1190, payable: 1150 });
    c.onSubmit();
    c.onSubmit();

    const [dto] = service.create.calls.mostRecent().args;
    expect(service.create).toHaveBeenCalledTimes(1);
    expect(dto).toEqual(
      jasmine.objectContaining({
        payment_form: '1',
        payment_means_code: '10',
        expense_account_code: '513595',
        withholding_concept_ids: [7],
      }),
    );
    expect(dto.client_request_id).toBeTruthy();
    expect(dto.items[0].taxes).toEqual([{ tax_name: 'IVA', tax_rate: 19, tax_type: 'iva' }]);
  });

  it('la ReteIVA sale solo del IVA, no del impuesto al consumo', () => {
    const draft = draftFixture();
    draft.draft.items[0].taxes = [
      { tax_name: 'IVA', tax_rate: 19, tax_type: 'iva', taxable_amount: 100000, tax_amount: 19000 },
      { tax_name: 'INC', tax_rate: 8, tax_type: 'inc', taxable_amount: 100000, tax_amount: 8000 },
    ];
    const c = setup(draft, 9, {
      options: {
        withholding_concepts: [
          { id: 8, name: 'ReteIVA', withholding_type: 'reteiva', rate: 0.15, min_base: 0 },
        ],
      },
    }).componentInstance;
    c.form.patchValue({ withholding_mode: 'choose' });
    c.form.patchValue({ withholding_pick: 8 });
    // 15 % de 19.000, no de 27.000.
    expect(c.totals()).toEqual({ subtotal: 100000, tax: 27000, total: 127000, payable: 124150 });
  });

  it('con el envío automático crea y envía en un paso', () => {
    const f = setup(null, null, { options: { auto_emit: true } });
    fill(f.componentInstance);
    expect(f.componentInstance.submitLabel()).toBe('Crear y enviar a la DIAN');
    f.componentInstance.onSubmit();
    expect(service.create.calls.mostRecent().args[0].emit_immediately).toBeTrue();
  });

  it('un adjunto que falla no deshace el documento guardado', async () => {
    const f = setup(null, null);
    const c = f.componentInstance;
    fill(c);
    c.onFile(new File(['x'], 'cuenta.pdf', { type: 'application/pdf' }));
    service.uploadAttachment.and.returnValue(throwError(() => new Error('S3')));
    const created: unknown[] = [];
    c.created.subscribe((value) => created.push(value));

    c.onSubmit();
    await flush();

    expect(service.uploadAttachment).toHaveBeenCalledWith(2, jasmine.any(File));
    expect(created.length).toBe(1);
    expect(c.isOpen()).toBeFalse();
  });

  it('corregir un rechazado carga sus datos y usa la ruta de corrección', () => {
    const editing = {
      id: 30,
      status: 'rejected',
      invoice_type: 'support_document',
      supplier_id: 5,
      issue_date: '2026-12-10T00:00:00.000Z',
      payment_form: '2',
      payment_means_code: '47',
      due_date: '2026-12-30T00:00:00.000Z',
      supplier_withholdings: [{ concept_id: 7, name: 'Servicios', rate: 0.04, base: 1000, amount: 40 }],
      invoice_items: [
        { id: 1, description: 'Flete', quantity: 1, unit_price: '1000.00', discount_amount: '0', tax_amount: '190.00' },
      ],
      invoice_taxes: [{ tax_name: 'IVA', tax_rate: '19.00', tax_type: 'iva' }],
    } as unknown as SupportDocumentDetail;
    const f = setup(null, null, { inputs: { editing } });
    const c = f.componentInstance;

    expect(c.modalTitle()).toBe('Corregir documento soporte');
    expect(c.totals()).toEqual({ subtotal: 1000, tax: 190, total: 1190, payable: 1150 });
    c.removeWithholding(7);
    c.onSubmit();

    expect(service.create).not.toHaveBeenCalled();
    const [id, dto, rejected] = service.update.calls.mostRecent().args;
    expect([id, rejected]).toEqual([30, true]);
    expect(dto).toEqual(
      jasmine.objectContaining({
        supplier_id: 5,
        due_date: '2026-12-30',
        payment_form: '2',
        withholding_concept_ids: [],
      }),
    );
  });

  it('corregir conserva todos los impuestos de cada línea', () => {
    const editing = {
      id: 30,
      status: 'rejected',
      invoice_type: 'support_document',
      supplier_id: 5,
      issue_date: '2026-12-10T00:00:00.000Z',
      payment_form: '1',
      invoice_items: [
        { id: 1, description: 'Licor', quantity: '0.5000', unit_price: '2000000', discount_amount: '0', tax_amount: '270000' },
        { id: 2, description: 'Flete', quantity: 1, unit_price: '100000', discount_amount: '0', tax_amount: '8000' },
      ],
      invoice_taxes: [
        { invoice_item_id: 1, tax_name: 'IVA', tax_rate: '19.00', tax_type: 'iva', tax_amount: '190000' },
        { invoice_item_id: 1, tax_name: 'INC', tax_rate: '8.00', tax_type: 'inc', tax_amount: '80000' },
        { invoice_item_id: 2, tax_name: 'INC', tax_rate: '8.00', tax_type: 'inc', tax_amount: '8000' },
      ],
    } as unknown as SupportDocumentDetail;
    const f = setup(null, null, { inputs: { editing } });
    const c = f.componentInstance;

    expect(text(f)).toContain('IVA 19 % + INC 8 %');
    expect(c.totals().tax).toBe(278000);
    expect(c.submitDisabled()).toBeFalse();
    c.form.patchValue({ issue_date: '2026-12-11' });
    c.onSubmit();

    const [, dto] = service.update.calls.mostRecent().args;
    expect(dto.items[0].taxes).toEqual([
      { tax_name: 'IVA', tax_rate: 19, tax_type: 'iva' },
      { tax_name: 'INC', tax_rate: 8, tax_type: 'inc' },
    ]);
    expect(dto.items[1].taxes).toEqual([{ tax_name: 'INC', tax_rate: 8, tax_type: 'inc' }]);
  });

  describe('corregir sin cambiar nada deja el mismo total', () => {
    const open = (item: object, taxes: object[], over: object = {}) => {
      const editing = {
        id: 30,
        status: 'rejected',
        invoice_type: 'support_document',
        supplier_id: 5,
        issue_date: '2026-12-10T00:00:00.000Z',
        due_date: '2026-12-10T00:00:00.000Z',
        payment_form: '1',
        invoice_items: [{ id: 1, description: 'Queso', discount_amount: '0', ...item }],
        invoice_taxes: taxes,
        ...over,
      } as unknown as SupportDocumentDetail;
      return setup(null, null, { inputs: { editing } });
    };
    const save = (c: SupportDocumentCreateComponent) => {
      c.onSubmit();
      return service.update.calls.mostRecent().args[1];
    };

    it('con el IVA incluido en el precio', () => {
      const f = open(
        { quantity: '1', unit_price: '119000', tax_amount: '19000', is_inclusive: true },
        [{ tax_name: 'IVA', tax_rate: '19.00', tax_type: 'iva', is_inclusive: true }],
      );
      const c = f.componentInstance;
      expect(c.totals()).toEqual({ subtotal: 100000, tax: 19000, total: 119000, payable: 119000 });
      expect(text(f)).toContain('Impuesto incluido');
      const [line] = save(c).items;
      expect(line.unit_price).toBe(119000);
      expect(line.is_inclusive).toBeTrue();
      expect(line.taxes).toEqual([{ tax_name: 'IVA', tax_rate: 19, tax_type: 'iva' }]);
    });

    it('con el precio por kilo y la cantidad en gramos', () => {
      const f = open(
        { quantity: '1000', unit_price: '28000', price_unit_quantity: 1000, product_id: 4, tax_amount: '5320' },
        [{ tax_name: 'IVA', tax_rate: '19.00', tax_type: 'iva', is_inclusive: false }],
      );
      const c = f.componentInstance;
      expect(c.totals()).toEqual({ subtotal: 28000, tax: 5320, total: 33320, payable: 33320 });
      expect(text(f)).toContain('Por cada 1000 unidades');
      const [line] = save(c).items;
      expect(line.taxes).toEqual([{ tax_name: 'IVA', tax_rate: 19, tax_type: 'iva' }]);
      expect(line.is_inclusive).toBeFalse();
    });

    it('con un impuesto incluido y otro adicional en la misma línea', () => {
      const f = open(
        { quantity: '1', unit_price: '119000', tax_amount: '27000', is_inclusive: false },
        [
          { invoice_item_id: 1, tax_name: 'IVA', tax_rate: '19', tax_type: 'iva', tax_amount: '19000', is_inclusive: true },
          { invoice_item_id: 1, tax_name: 'INC', tax_rate: '8', tax_type: 'inc', tax_amount: '8000', is_inclusive: false },
        ],
      );
      const c = f.componentInstance;
      expect(c.totals().total).toBe(127000);
      expect(save(c).items[0].taxes).toEqual([
        { tax_name: 'IVA', tax_rate: 19, tax_type: 'iva', is_inclusive: true },
        { tax_name: 'INC', tax_rate: 8, tax_type: 'inc', is_inclusive: false },
      ]);
    });

    it('conserva la unidad de una línea libre, también con dos impuestos', () => {
      const kilo = { quantity: '3', unit_price: '1000', unit_code: 'KGM' };
      const single = open({ ...kilo, tax_amount: '570' }, [
        { tax_name: 'IVA', tax_rate: '19', tax_type: 'iva' },
      ]).componentInstance;
      expect(save(single).items[0].unit_code).toBe('KGM');
      TestBed.resetTestingModule();
      const double = open({ ...kilo, tax_amount: '810' }, [
        { invoice_item_id: 1, tax_name: 'IVA', tax_rate: '19', tax_type: 'iva', tax_amount: '570' },
        { invoice_item_id: 1, tax_name: 'INC', tax_rate: '8', tax_type: 'inc', tax_amount: '240' },
      ]).componentInstance;
      expect(save(double).items[0].unit_code).toBe('KGM');
    });

    for (const invoice_item_id of [1, null]) {
      it(`conserva la tarifa 0 % guardada en ${invoice_item_id ? 'la línea' : 'la cabecera'}`, () => {
        const c = open({ quantity: '1', unit_price: '1000', tax_amount: '0' }, [
          { invoice_item_id, tax_name: 'IVA', tax_rate: '0', tax_type: 'iva', tax_amount: '0' },
        ]).componentInstance;
        expect(c.totals().total).toBe(1000);
        const [line] = save(c).items;
        expect(line.taxes).toEqual([{ tax_name: 'IVA', tax_rate: 0, tax_type: 'iva' }]);
        expect('tax_amount' in line).toBeFalse();
      });
    }

    it('una línea sin impuesto sigue sin impuesto', () => {
      const c = open({ quantity: '1', unit_price: '1000', tax_amount: '0' }, []).componentInstance;
      expect(save(c).items[0].taxes).toBeUndefined();
    });

    it('de contado, la fecha de pago acompaña a la de emisión', () => {
      const item = { quantity: '1', unit_price: '1000', tax_amount: '0' };
      const cash = open(item, []).componentInstance;
      cash.form.patchValue({ issue_date: '2026-12-25' });
      expect(save(cash).due_date).toBe('2026-12-25');
    });

    it('a crédito, el vencimiento no se mueve solo', () => {
      const item = { quantity: '1', unit_price: '1000', tax_amount: '0' };
      const credit = open(item, [], { payment_form: '2' }).componentInstance;
      credit.form.patchValue({ issue_date: '2026-12-25' });
      expect(credit.form.value.due_date).toBe('2026-12-10');
    });
  });

  it('avisa que una retención escrita a mano se reemplaza al guardar', () => {
    const editing = {
      id: 30,
      status: 'rejected',
      supplier_id: 5,
      issue_date: '2026-12-10T00:00:00.000Z',
      withholding_amount: '100000',
      supplier_withholdings: null,
      invoice_items: [],
      invoice_taxes: [],
    } as unknown as SupportDocumentDetail;
    const f = setup(null, null, { inputs: { editing } });
    expect(text(f)).toContain('$100000 de retención escritos a mano');
  });

  it('desde una orden de compra elige la retención por concepto, no por monto', () => {
    const f = setup(draftFixture());
    const c = f.componentInstance;
    expect(text(f)).not.toContain('Retenciones aplicadas');
    c.form.patchValue({ withholding_mode: 'choose' });
    c.form.patchValue({ withholding_pick: 7 });
    expect(c.totals()).toEqual({ subtotal: 100000, tax: 19000, total: 119000, payable: 115000 });
    c.onSubmit();
    const [, dto] = service.createFromPurchaseOrder.calls.mostRecent().args;
    expect(dto.withholding_concept_ids).toEqual([7]);
    expect('withholding_amount' in dto).toBeFalse();
  });

  it('al corregir uno nacido de una orden de compra no deja cambiar el proveedor', () => {
    const editing = {
      id: 30,
      status: 'rejected',
      invoice_type: 'support_document',
      supplier_id: 5,
      issue_date: '2026-12-10',
      invoice_items: [],
    } as unknown as SupportDocumentDetail;
    expect(setup(null, null, { inputs: { editing } }).componentInstance.supplierLocked()).toBeFalse();
    TestBed.resetTestingModule();
    const from_order = { ...editing, purchase_order: { id: 9, order_number: 'OC-9' } };
    expect(
      setup(null, null, { inputs: { editing: from_order } }).componentInstance.supplierLocked(),
    ).toBeTrue();
  });

  it('con el original escrito a mano también avisa las declaraciones cerradas', () => {
    // `debounceTime` mira también la fecha, no solo el temporizador.
    jasmine.clock().install().mockDate(new Date(2026, 11, 25));
    try {
      const c = setup(null, null).componentInstance;
      c.form.controls['invoice_type'].setValue('support_adjustment_note');
      c.form.controls['related_invoice_id'].setValue(1);
      c.form.controls['related_invoice_id'].setValue(100);
      jasmine.clock().tick(500);
      expect(service.getClosedDeclarations.calls.allArgs()).toEqual([[100]]);
    } finally {
      jasmine.clock().uninstall();
    }
  });

  describe('la nota ofrece los impuestos de la compra', () => {
    const inc = [{ tax_name: 'INC', tax_rate: '8.00', tax_type: 'inc' }];
    const offered = (c: SupportDocumentCreateComponent) =>
      c.taxRateOptions().map((option) => option.label);

    it('desde el detalle, con el nombre y el tipo del original', () => {
      const c = setup(null, null, {
        inputs: {
          adjustmentOf: { id: 100, invoice_number: 'DS100', supplier_id: 5, invoice_taxes: inc },
        },
      }).componentInstance;
      expect(offered(c)).toContain('INC 8 %');
      c.addItem();
      c.itemsArray.at(0).patchValue({ description: 'Devolución', unit_price: 1000, tax_rate: 8 });
      expect(c.totals().total).toBe(1080);
      c.onSubmit();
      const [dto] = service.create.calls.mostRecent().args;
      expect(dto.items[0].taxes).toEqual([{ tax_name: 'INC', tax_rate: 8, tax_type: 'inc' }]);
    });

    it('con el original escrito a mano, y los quita si se escribe otro', () => {
      // `debounceTime` mira también la fecha, no solo el temporizador.
      jasmine.clock().install().mockDate(new Date(2026, 11, 25));
      try {
        const c = setup(null, null).componentInstance;
        service.getById.and.returnValue(
          of({ success: true, data: { invoice_type: 'support_document', invoice_taxes: inc } }),
        );
        c.form.controls['invoice_type'].setValue('support_adjustment_note');
        c.form.controls['related_invoice_id'].setValue(100);
        jasmine.clock().tick(500);
        expect(service.getById.calls.allArgs()).toEqual([[100]]);
        expect(offered(c)).toContain('INC 8 %');
        c.addItem();
        c.itemsArray.at(0).patchValue({ tax_rate: 8 });

        c.form.controls['related_invoice_id'].setValue(101);
        expect(offered(c)).not.toContain('INC 8 %');
        expect(c.itemsArray.at(0).value.tax_rate).toBe(0);
      } finally {
        jasmine.clock().uninstall();
      }
    });
  });

  it('la nota de ajuste avisa las declaraciones cerradas y no pide retención', () => {
    const f = setup(null, null, {
      inputs: { adjustmentOf: { id: 100, invoice_number: 'DS100', supplier_id: 5 } },
      closed: [
        {
          id: 1,
          declaration_type: 'withholding',
          status: 'submitted',
          period_start: '2026-11-01T00:00:00.000Z',
          period_end: '2026-11-30T00:00:00.000Z',
        },
      ],
    });
    f.detectChanges();
    const c = f.componentInstance;

    expect(service.getClosedDeclarations).toHaveBeenCalledWith(100);
    expect(text(f)).toContain('Retención en la fuente');
    c.addItem();
    c.itemsArray.at(0).patchValue({ description: 'Devolución', quantity: 1, unit_price: 100 });
    c.onSubmit();

    const [dto] = service.create.calls.mostRecent().args;
    expect(dto.related_invoice_id).toBe(100);
    expect(dto.withholding_concept_ids).toBeUndefined();
    expect(dto.withholding_amount).toBeUndefined();
  });

  describe('llenar con IA (QUI-1548)', () => {
    const scan = (
      overrides: Partial<SupportDocumentScanResult> = {},
      vendor: Partial<SupportDocumentScanResult['vendor']> = {},
    ): SupportDocumentScanResult => ({
      readable: true,
      vendor: {
        document_type: '31',
        document_number: '1020304050',
        verification_digit: '1',
        name: 'Juana Pérez',
        person_type: 'NATURAL',
        email: null,
        phone: null,
        address: 'Calle 10',
        municipality_code: '11001',
        city_name: 'Bogotá',
        department_name: 'Bogotá',
        postal_code: null,
        existing_supplier: null,
        ...vendor,
      },
      document: {
        reference: 'CC-012',
        issue_date: '2026-12-01',
        due_date: null,
        payment_form: null,
      },
      account: { code: '513595', name: 'Otros servicios' },
      lines: [{ description: 'Fachada', quantity: 2, unit_price: 400000, tax_rate: 19 }],
      missing: [],
      warnings: [],
      ...overrides,
    });
    const pdf = new File(['x'], 'cuenta.pdf', { type: 'application/pdf' });

    it('llena el formulario, adjunta el archivo y crea en borrador aunque la tienda envíe sola', async () => {
      const f = setup(null, null, { options: { auto_emit: true } });
      const c = f.componentInstance;
      c.onScanned({
        result: scan({}, { existing_supplier: { id: 7, name: 'Juana' } }),
        files: [pdf],
      });
      f.detectChanges();

      expect(c.supplierOptions().map((o) => o.value)).toEqual([7]);
      expect(c.submitLabel()).toBe('Crear borrador');
      expect(c.footerHint()).toContain('Queda en borrador');
      expect(text(f)).toContain('cuenta.pdf');
      c.onSubmit();
      await flush();

      const [dto] = service.create.calls.mostRecent().args;
      expect(dto).toEqual(
        jasmine.objectContaining({
          supplier_id: 7,
          issue_date: '2026-12-01',
          expense_account_code: '513595',
          notes: 'Soporte del proveedor: CC-012',
        }),
      );
      expect(dto.emit_immediately).toBeUndefined();
      expect(dto.items[0]).toEqual(
        jasmine.objectContaining({ description: 'Fachada', quantity: 2, unit_price: 400000 }),
      );
      expect(service.uploadAttachment).toHaveBeenCalledWith(2, pdf);
    });

    it('un proveedor nuevo se crea con lo leído y queda elegido', () => {
      const f = setup(null, null);
      const c = f.componentInstance;
      c.onScanned({ result: scan(), files: [] });
      f.detectChanges();
      expect(text(f)).toContain('no está en tus proveedores');

      c.createVendor();
      expect(c.supplierPrefill()).toEqual(
        jasmine.objectContaining({
          code: 'PROV-1020304050',
          name: 'Juana Pérez',
          document_type: '31',
        }),
      );
      c.onSaveSupplier({ name: 'Juana Pérez', code: 'PROV-1020304050' });
      expect(suppliers.createSupplier).toHaveBeenCalledTimes(1);
      expect(suppliers.updateSupplier).not.toHaveBeenCalled();
      expect(c.form.controls['supplier_id'].value).toBe(44);
      expect(c.newVendor()).toBeNull();
    });

    it('sin permiso para crear proveedores no ofrece el botón y dice a quién pedirlo', () => {
      canCreateSuppliers = false;
      const f = setup(null, null);
      expect(text(f)).not.toContain('Crear proveedor');
      f.componentInstance.onScanned({ result: scan(), files: [] });
      f.detectChanges();
      expect(text(f)).not.toContain('Crear proveedor');
      expect(text(f)).toContain('Pide a un administrador que lo cree');
      canCreateSuppliers = true;
    });

    it('lo que no se leyó queda vacío y se pide al crear', () => {
      const f = setup(null, null);
      const c = f.componentInstance;
      c.onScanned({
        result: scan(
          {
            document: { reference: null, issue_date: null, due_date: null, payment_form: null },
            lines: [{ description: 'Fachada', quantity: 1, unit_price: null, tax_rate: 0 }],
          },
          { existing_supplier: { id: 7, name: 'Juana' } },
        ),
        files: [],
      });
      c.onSubmit();
      f.detectChanges();
      expect(service.create).not.toHaveBeenCalled();
      expect(c.submitError()).toBe('Falta: la fecha de emisión, el precio.');
    });

    it('mientras la IA lee, el formulario espera y no se puede crear', () => {
      pendingScan = new Subject<SupportDocumentScanResult>();
      const f = setup(null, null);
      pendingScan = null;
      const c = f.componentInstance;
      const form = (f.nativeElement as HTMLElement).querySelector('form')!;
      f.detectChanges();
      expect(c.reading()).toBeTrue();
      expect(form.hasAttribute('inert')).toBeTrue();
      expect(c.submitBlocked()).toBeTrue();

      const panel = f.debugElement.query(By.directive(SupportDocumentAiPanelComponent));
      (panel.componentInstance as SupportDocumentAiPanelComponent).cancel();
      f.detectChanges();
      expect(form.hasAttribute('inert')).toBeFalse();
      expect(c.submitBlocked()).toBeFalse();
    });

    it('de varios archivos adjunta la cuenta de cobro, no el RUT, y lo avisa', () => {
      const c = setup(null, null).componentInstance;
      const rut = new File(['x'], 'RUT.pdf', { type: 'application/pdf' });
      c.onScanned({ result: scan(), files: [rut, pdf] });
      expect(c.file()).toBe(pdf);
      expect(TestBed.inject(ToastService).warning).toHaveBeenCalledWith(
        jasmine.stringContaining('cuenta.pdf'),
      );
    });

    it('un archivo que no se entendió no toca lo escrito', () => {
      const c = setup(null, null).componentInstance;
      fill(c);
      c.onScanned({ result: scan({ readable: false, lines: [] }), files: [] });
      expect(c.itemsArray.length).toBe(1);
      expect(c.form.controls['supplier_id'].value).toBe(5);
      expect(c.filledWithAi()).toBeFalse();
    });
  });

  it('la ventana manual dice qué falta en cada paso y al crear (QUI-1548)', () => {
    const f = setup(null, null);
    const c = f.componentInstance;
    expect(c.submitBlocked()).toBeFalse();
    c.onSubmit();
    f.detectChanges();
    expect(c.submitError()).toBe(
      'Falta: elegir o crear el proveedor, agregar al menos un ítem.',
    );
    expect(service.create).not.toHaveBeenCalled();

    fill(c);
    f.detectChanges();
    expect(c.guideSteps().every((step) => step.missing.length === 0)).toBeTrue();
    expect(c.footerHint()).toBe('');
  });
});
