import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { of, throwError } from 'rxjs';

import { StorePurchaseOrderDetailComponent } from './purchase-order-detail.component';
import { PurchaseOrdersService } from '../../../../inventory/services/purchase-orders.service';
import { DispatchNotesService } from '../../../../dispatch-notes/services/dispatch-notes.service';
import { PurchaseOrderPrintService } from '../../services/purchase-order-print.service';
import { SupportDocumentService } from '../../../../invoicing/services/support-document.service';
import { WithholdingTaxService } from '../../../../withholding-tax/services/withholding-tax.service';
import { ToastService, DialogService } from '../../../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import type { PurchaseOrderSupportContext } from '../../../../invoicing/interfaces/support-document.interface';

/**
 * QUI-684 S1/S6.1 — «Generar documento soporte» aparece en TODA orden de
 * compra cuando la tienda tiene habilitado el documento soporte, tenga o no
 * factura de compra adjunta y sin importar su estado. Se instancia la clase en
 * contexto de inyección: lo que se prueba es `headerActions`, no la plantilla.
 */
describe('StorePurchaseOrderDetailComponent — acción «Generar documento soporte» (QUI-684)', () => {
  const PO_ID = 40;

  /** Cualquier método no declarado responde `{ data: [] }`, como un servicio vacío. */
  const emptyService = <T extends object>(overrides: Partial<Record<keyof T, unknown>> = {}) =>
    new Proxy(overrides as T, {
      get: (target, key) =>
        key in target ? (target as Record<PropertyKey, unknown>)[key] : () => of({ data: [] }),
    });

  const context = (
    over: Partial<PurchaseOrderSupportContext['purchase_order']> = {},
    enabled = true,
  ): PurchaseOrderSupportContext => ({
    enabled,
    purchase_order: {
      id: PO_ID,
      order_number: 'OC-40',
      status: 'received',
      supplier_id: 5,
      total_amount: 119000,
      has_supplier_invoice: false,
      supplier_invoice_number: null,
      supplier_invoice_date: null,
      invoice_attachments_count: 0,
      ...over,
    },
    active_document_id: null,
    documents: [],
  });

  let preview: jasmine.Spy;

  const build = (support: () => unknown, order: object = {}, payments: object[] = []) => {
    preview = jasmine
      .createSpy('previewWithholding')
      .and.returnValue(of({ lines: [], total_withholding: 107000 }));
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { paramMap: convertToParamMap({ id: String(PO_ID) }) } },
        },
        { provide: Router, useValue: { navigate: jasmine.createSpy('navigate') } },
        {
          provide: PurchaseOrdersService,
          useValue: emptyService<PurchaseOrdersService>({
            getPurchaseOrderById: () =>
              of({ data: { id: PO_ID, status: 'received', purchase_order_items: [], ...order } }),
            getPurchaseOrderPayments: () => of({ data: payments }),
          }),
        },
        { provide: DispatchNotesService, useValue: emptyService<DispatchNotesService>() },
        { provide: PurchaseOrderPrintService, useValue: emptyService<PurchaseOrderPrintService>() },
        { provide: ToastService, useValue: emptyService<ToastService>() },
        { provide: DialogService, useValue: emptyService<DialogService>() },
        {
          provide: CurrencyFormatService,
          useValue: emptyService<CurrencyFormatService>({ format: (v: number) => `$${v}` }),
        },
        {
          provide: SupportDocumentService,
          useValue: { getPurchaseOrderContext: jasmine.createSpy('ctx').and.callFake(support) },
        },
        { provide: WithholdingTaxService, useValue: { previewWithholding: preview } },
      ],
    });
    return TestBed.runInInjectionContext(() => new StorePurchaseOrderDetailComponent());
  };

  const hasSupportAction = (c: StorePurchaseOrderDetailComponent) =>
    c.headerActions().some((a) => a.id === 'support-doc' && a.label === 'Generar documento soporte');

  it('QUI-1421: lo castigado no queda como saldo ni ofrece «Pagar»', () => {
    const detail = (written_off_amount: number) => {
      TestBed.resetTestingModule();
      return build(
        () => of({ success: true, data: context() }),
        { total_amount: 120000, written_off_amount },
        [{ id: 1, amount: '60000' }],
      );
    };
    const pending = detail(0);
    expect(pending.remaining()).toBe(60000);
    expect(pending.canRegisterPayment()).toBeTrue();
    const forgiven = detail(60000);
    expect(forgiven.remaining()).toBe(0);
    expect(forgiven.canRegisterPayment()).toBeFalse();
  });

  describe('QUI-1422: retención sin practicar que avisa «Pagar»', () => {
    const order = {
      supplier_id: 5,
      subtotal_amount: '2000000',
      tax_amount: '380000',
      total_amount: '2380000',
      purchase_order_items: [
        { id: 1, product_id: 7, quantity_ordered: 2, unit_cost: '1000000', tax_amount: '380000' },
      ],
    };
    const support = (documents: object[] = []) => () =>
      of({ success: true, data: { ...context(), documents } });

    it('la estima como Confirmación y no toca el saldo que se propone', () => {
      const c = build(support([{ id: 1, status: 'draft' }]), order);
      expect(preview).toHaveBeenCalledOnceWith({
        role: 'practiced',
        supplier_id: 5,
        base: 2000000,
        ivaAmount: 380000,
        items: [{ product_id: 7, base: 2000000, ivaAmount: 380000 }],
      });
      expect(c.pendingWithholding()).toBe(107000);
      expect(c.remaining()).toBe(2380000);
    });

    it('sigue avisando tras un abono y sin permiso de facturación', () => {
      const c = build(() => throwError(() => ({ status: 403 })), order, [{ id: 1, amount: '1000000' }]);
      expect(c.pendingWithholding()).toBe(107000);
    });

    it('no avisa si el documento soporte ya fue aceptado', () => {
      const c = build(support(), { ...order, support_document_accepted: true });
      expect(c.pendingWithholding()).toBe(0);
      expect(preview).not.toHaveBeenCalled();
      TestBed.resetTestingModule();
      expect(build(support([{ id: 1, status: 'accepted' }]), order).pendingWithholding()).toBe(0);
    });

    it('no la calcula en una compra ya pagada', () => {
      build(support(), order, [{ id: 1, amount: '2380000' }]);
      expect(preview).not.toHaveBeenCalled();
    });
  });

  it('aparece en una OC recibida SIN factura de compra adjunta', () => {
    const c = build(() => of({ success: true, data: context() }));
    expect(TestBed.inject(SupportDocumentService).getPurchaseOrderContext).toHaveBeenCalledWith(PO_ID);
    expect(hasSupportAction(c)).toBeTrue();
  });

  it('aparece también CON factura de compra adjunta (el aviso es informativo)', () => {
    const c = build(() =>
      of({
        success: true,
        data: context({ has_supplier_invoice: true, supplier_invoice_number: 'FC-77' }),
      }),
    );
    expect(hasSupportAction(c)).toBeTrue();
  });

  it('no aparece si la tienda no tiene habilitado el documento soporte o la consulta falla', () => {
    expect(hasSupportAction(build(() => of({ success: true, data: context({}, false) })))).toBeFalse();
    TestBed.resetTestingModule();
    expect(hasSupportAction(build(() => throwError(() => ({ status: 403 }))))).toBeFalse();
  });
});
