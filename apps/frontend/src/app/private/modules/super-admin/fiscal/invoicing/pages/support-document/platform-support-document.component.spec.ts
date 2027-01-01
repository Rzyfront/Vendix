import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Subject, of, throwError } from 'rxjs';

import {
  DialogService,
  ToastService,
} from '../../../../../../../shared/components';
import { SupportDocumentScanService } from '../../../../../../../shared/components/support-document-assist/support-document-scan.service';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency';
import type {
  VendorSupportAdjustmentPreview,
  VendorSupportAdjustmentNote,
  VendorSupportAdjustments,
  VendorSupportDocument,
  VendorSupportFiscalTransmission,
} from '../../../../subscriptions/interfaces/fiscal-billing.interface';
import { FiscalBillingAdminService } from '../../../../subscriptions/services/fiscal-billing-admin.service';
import { SuperadminFiscalService } from '../../../services/superadmin-fiscal.service';
import { PlatformInvoicingStore } from '../../platform-invoicing.store';
import { VendorSupportDocumentFormModalComponent } from '../../components/vendor-support-document-form-modal/vendor-support-document-form-modal.component';
import { VendorSupportAdjustmentModalComponent } from '../../components/vendor-support-adjustment-modal/vendor-support-adjustment-modal.component';
import { PlatformSupportDocumentComponent } from './platform-support-document.component';

const doc = (
  over: Partial<VendorSupportDocument> = {},
): VendorSupportDocument => ({
  id: 7,
  status: 'approved',
  vendor_document_type: '31',
  vendor_nit: '900123456',
  vendor_nit_dv: '8',
  vendor_name: 'Ana Prueba',
  vendor_person_type: '2',
  vendor_country_code: 'CO',
  vendor_department_name: 'Antioquia',
  vendor_city_code: '05001',
  vendor_city_name: 'Medellín',
  vendor_address: 'Calle 1 # 2-3',
  vendor_postal_code: '050021',
  vendor_email: null,
  invoice_number: 'CC-1',
  issue_date: '2026-12-01T00:00:00.000Z',
  items: [{ description: 'Diseño', quantity: 2, unit_price: 50000 }],
  subtotal: '100000',
  tax_rate: '0',
  tax_amount: '0',
  total: '100000',
  withholdings: [],
  withholding_amount: '0',
  payment_form: '1',
  payment_means_code: '47',
  due_date: null,
  account_code: '511095',
  description: null,
  has_pdf: false,
  fiscal_outcome: 'none',
  fiscal_transmission: null,
  actions: {
    can_edit: false,
    can_correct: true,
    can_transmit: true,
    void_blocked_reason: null,
  },
  ...over,
});

const transmission = (outcome: string) =>
  ({
    id: 3,
    source_id: 7,
    document_number: 'VEDS1',
    fiscal_outcome: outcome,
    error_message: 'Dirección inválida',
    vendor_support_document: { vendor_name: 'Ana Prueba', total: '100000' },
  }) as unknown as VendorSupportFiscalTransmission;

const note = (over: Partial<VendorSupportAdjustmentNote> = {}) =>
  ({
    id: 91,
    document_number: 'NASV1',
    outcome: 'accepted',
    error_message: null,
    type: 'partial',
    concept_code: '3',
    reason: 'Descuento acordado',
    lines: [{ index: 0, amount: '500.00' }],
    total: '500.00',
    net_amount: '500.00',
    withholdings: [],
    refund_due: null,
    entry_missing: false,
    can_post_entry: false,
    moved_entry_date: null,
    missed_declarations: [],
    ...over,
  }) as VendorSupportAdjustmentNote;

const adjustments = (
  over: Partial<VendorSupportAdjustments> = {},
): VendorSupportAdjustments => ({
  version: 'approved:0:0:0',
  is_test: false,
  document_number: 'VEDS1',
  open_note_id: null,
  blocked_reason: null,
  remaining: {
    subtotal: '100000.00',
    tax_amount: '0.00',
    total: '100000.00',
    withholding_amount: '0.00',
    net_amount: '100000.00',
    lines: [
      { index: 0, description: 'Diseño', amount: '100000.00', remaining: '100000.00' },
    ],
  },
  notes: [],
  ...over,
});

describe('Documento soporte de la plataforma', () => {
  let api: jasmine.SpyObj<FiscalBillingAdminService>;
  let toast: jasmine.SpyObj<ToastService>;
  let dialog: jasmine.SpyObj<DialogService>;
  let ready: boolean;
  let auto: boolean;

  const page = (list: unknown[]) =>
    of({
      data: list,
      meta: { total: list.length, page: 1, limit: 10, totalPages: 1 },
    }) as never;

  beforeEach(() => {
    ready = true;
    auto = false;
    api = jasmine.createSpyObj<FiscalBillingAdminService>('api', [
      'getVendorSupportFiscalConfig',
      'listVendorSupportTransmissions',
      'listVendorSupportDocuments',
      'getVendorSupportDocument',
      'saveVendorSupportDocument',
      'runVendorSupportDocumentAction',
      'retryVendorSupportTransmission',
      'deleteVendorSupportDocument',
      'listWithholdingConcepts',
      'getVendorSupportAdjustments',
      'previewVendorSupportAdjustment',
      'sendVendorSupportAdjustment',
      'runVendorSupportAdjustmentAction',
    ]);
    api.getVendorSupportAdjustments.and.returnValue(of(adjustments()));
    api.getVendorSupportFiscalConfig.and.callFake(
      () =>
        of({
          credentials_ready: ready,
          settings: {
            is_enabled: true,
            auto_transmit: auto,
            environment: 'test',
            invoice_resolution_id: null,
          },
          stats: { accepted: 0, pending: 0, errors: 0 },
        }) as never,
    );
    api.listVendorSupportDocuments.and.returnValue(page([doc()]));
    api.listVendorSupportTransmissions.and.returnValue(
      page([transmission('rejected')]),
    );
    api.getVendorSupportDocument.and.returnValue(of(doc()));
    api.listWithholdingConcepts.and.returnValue(of([]));
    toast = jasmine.createSpyObj<ToastService>('toast', [
      'success',
      'error',
      'warning',
      'info',
    ]);
    dialog = jasmine.createSpyObj<DialogService>('dialog', ['confirm']);
    dialog.confirm.and.resolveTo(true);

    TestBed.configureTestingModule({
      imports: [
        PlatformSupportDocumentComponent,
        VendorSupportDocumentFormModalComponent,
      ],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: FiscalBillingAdminService, useValue: api },
        { provide: SupportDocumentScanService, useValue: { resume: () => null } },
        {
          provide: SuperadminFiscalService,
          useValue: {
            getSupportDocumentAccounts: () =>
              of([{ code: '511095', name: 'Honorarios' }]),
          },
        },
        { provide: ToastService, useValue: toast },
        { provide: DialogService, useValue: dialog },
        {
          provide: PlatformInvoicingStore,
          useValue: {
            loadResolutions: () => undefined,
            resolutionOptions: () => [],
            configured: signal(false),
          },
        },
        {
          provide: CurrencyFormatService,
          useValue: {
            currencySymbol: signal('$'),
            currencyFormatStyle: signal('comma_dot'),
            currencyDecimals: signal(0),
            resolution: signal('resolved'),
            loadCurrency: () => Promise.resolve(),
            format: (value: number) => `$${value}`,
          },
        },
      ],
    });
  });

  const text = (fixture: ComponentFixture<unknown>): string =>
    (fixture.nativeElement as HTMLElement).textContent ?? '';

  async function render() {
    const fixture = TestBed.createComponent(PlatformSupportDocumentComponent);
    await fixture.whenStable();
    return fixture;
  }

  it('avisa de credenciales solo cuando le faltan al documento soporte', async () => {
    expect(text(await render())).not.toContain('Sin credenciales DIAN');
    ready = false;
    expect(text(await render())).toContain('Sin credenciales DIAN');
  });

  it('muestra proveedor, total y motivo del rechazo en las transmisiones', async () => {
    api.listVendorSupportDocuments.and.returnValue(page([]));
    const shown = text(await render());
    expect(shown).toContain('Ana Prueba');
    expect(shown).toContain('$100000');
    expect(shown).toContain('Dirección inválida');
  });

  it('un doble clic en «Enviar a la DIAN» envía una sola vez', async () => {
    const pending = new Subject<unknown>();
    api.runVendorSupportDocumentAction.and.returnValue(pending);
    const { componentInstance: view } = await render();
    const first = view.run('transmit', doc());
    const second = view.run('transmit', doc());
    api.getVendorSupportDocument.and.returnValue(
      of(doc({ fiscal_outcome: 'accepted' })),
    );
    // Deja que la petición salga antes de responderla.
    await new Promise((resolve) => setTimeout(resolve));
    pending.next({});
    pending.complete();
    await Promise.all([first, second]);

    expect(api.runVendorSupportDocumentAction).toHaveBeenCalledOnceWith(
      7,
      'transmit',
    );
    expect(toast.success).toHaveBeenCalledOnceWith(
      'La DIAN aceptó el documento soporte',
    );
    expect(view.busy()).toBeNull();
  });

  it('si la emisión está apagada lo explica en vez de decir que se envió', async () => {
    api.runVendorSupportDocumentAction.and.returnValue(
      of({ skipped: true, reason: 'vendor_support_fiscal_disabled' }),
    );
    const { componentInstance: view } = await render();
    await view.run('transmit', doc());
    expect(toast.warning).toHaveBeenCalledWith(
      jasmine.stringContaining('La emisión está apagada'),
    );
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('no envía ni reintenta sin confirmar', async () => {
    dialog.confirm.and.resolveTo(false);
    const { componentInstance: view } = await render();
    await view.run('transmit', doc());
    await view.onRetry(transmission('rejected'));
    expect(dialog.confirm).toHaveBeenCalledTimes(2);
    expect(api.runVendorSupportDocumentAction).not.toHaveBeenCalled();
    expect(api.retryVendorSupportTransmission).not.toHaveBeenCalled();
    expect(view.retryingId()).toBeNull();
  });

  it('aprobar solo pide confirmar si además envía a la DIAN', async () => {
    api.runVendorSupportDocumentAction.and.returnValue(of(doc()));
    const manual = await render();
    await manual.componentInstance.run('approve', doc({ status: 'pending' }));
    expect(dialog.confirm).not.toHaveBeenCalled();
    expect(api.runVendorSupportDocumentAction).toHaveBeenCalledTimes(1);

    auto = true;
    dialog.confirm.and.resolveTo(false);
    const automatic = await render();
    await automatic.componentInstance.run('approve', doc({ status: 'pending' }));
    expect(dialog.confirm).toHaveBeenCalledTimes(1);
    expect(api.runVendorSupportDocumentAction).toHaveBeenCalledTimes(1);
  });

  it('si el envío automático no arrancó, dice por qué', async () => {
    api.runVendorSupportDocumentAction.and.returnValue(
      of(doc({ send_error: 'La resolución no está vigente.' })),
    );
    const { componentInstance: view } = await render();
    await view.run('approve', doc({ status: 'pending' }));
    expect(toast.warning).toHaveBeenCalledWith(
      'La resolución no está vigente.',
      'Quedó aprobado, pero no se envió',
    );
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('«Contabilizar» registra lo que falta sin preguntar por el envío', async () => {
    auto = true;
    api.runVendorSupportDocumentAction.and.returnValue(of({}));
    api.getVendorSupportDocument.and.returnValue(
      of(doc({ approved_journal_entry_id: 5 })),
    );
    const { componentInstance: view } = await render();
    await view.run('post-entry', doc());
    expect(dialog.confirm).not.toHaveBeenCalled();
    expect(api.runVendorSupportDocumentAction).toHaveBeenCalledOnceWith(
      7,
      'approve',
    );
    expect(toast.success).toHaveBeenCalledOnceWith(
      'Documento soporte contabilizado',
    );

    api.getVendorSupportDocument.and.returnValue(of(doc()));
    await view.run('post-entry', doc());
    expect(toast.warning).toHaveBeenCalledWith(
      jasmine.any(String),
      'No se pudo contabilizar',
    );
  });

  it('«Contabilizar» en uno anulado repite la anulación, sin preguntar', async () => {
    const voided = doc({ status: 'void' });
    api.runVendorSupportDocumentAction.and.returnValue(of({}));
    api.getVendorSupportDocument.and.returnValue(of(voided));
    const { componentInstance: view } = await render();
    await view.run('post-entry', voided);
    expect(dialog.confirm).not.toHaveBeenCalled();
    expect(api.runVendorSupportDocumentAction).toHaveBeenCalledOnceWith(
      7,
      'void',
    );
    expect(toast.success).toHaveBeenCalledOnceWith(
      'Documento soporte contabilizado',
    );
  });

  it('si una acción falla, el detalle abierto muestra el estado real', async () => {
    api.runVendorSupportDocumentAction.and.returnValue(
      throwError(() => ({ error: { message: 'Ya no se puede.' } })),
    );
    api.getVendorSupportDocument.and.returnValue(of(doc({ status: 'void' })));
    const { componentInstance: view } = await render();
    view.openDetail(doc());
    await view.run('mark-paid', doc());
    expect(view.selected()?.status).toBe('void');
  });

  it('no anula ni elimina sin confirmar', async () => {
    dialog.confirm.and.resolveTo(false);
    const { componentInstance: view } = await render();
    await view.run('void', doc());
    await view.run('delete', doc({ status: 'pending' }));
    expect(api.runVendorSupportDocumentAction).not.toHaveBeenCalled();
    expect(api.deleteVendorSupportDocument).not.toHaveBeenCalled();
    expect(view.busy()).toBeNull();
  });

  it('al anular avisa si la compra ya se declaró, y deja continuar', async () => {
    api.runVendorSupportDocumentAction.and.returnValue(of({}));
    const { componentInstance: view } = await render();
    const message = () => dialog.confirm.calls.mostRecent().args[0].message;
    await view.run('void', doc());
    expect(message()).not.toContain('declaración');

    api.getVendorSupportDocument.and.returnValue(
      of(
        doc({
          closed_declarations: [
            {
              id: 4,
              declaration_type: 'withholding',
              period_start: '2026-11-01T00:00:00.000Z',
              period_end: '2026-11-30T00:00:00.000Z',
            },
          ],
        }),
      ),
    );
    await view.run('void', doc());
    expect(message()).toContain(
      'Retención en la fuente del 01/11/2026 al 30/11/2026',
    );
    expect(api.runVendorSupportDocumentAction).toHaveBeenCalledTimes(2);
  });

  it('muestra el motivo del servidor cuando algo falla', async () => {
    api.runVendorSupportDocumentAction.and.returnValue(
      throwError(() => ({
        error: {
          error_code: 'SYS_CONFLICT_001',
          message: 'Este documento soporte ya no se puede modificar.',
        },
      })),
    );
    const { componentInstance: view } = await render();
    await view.run('approve', doc());
    expect(toast.error).toHaveBeenCalledWith(
      'Este documento soporte ya no se puede modificar.',
      'Error',
    );
  });

  it('solo ofrece reintentar lo que la DIAN no tiene aceptado ni en curso', async () => {
    const { componentInstance: view } = await render();
    const retryable = (outcome: string) => view.canRetry(transmission(outcome));
    expect(['rejected', 'failed', 'uncertain'].every(retryable)).toBeTrue();
    expect(['accepted', 'in_progress', 'cancelled'].some(retryable)).toBeFalse();
  });

  it('en el detalle bloquea «Anular» y explica por qué', async () => {
    const fixture = await render();
    const reason =
      'La DIAN ya lo aceptó: solo se puede anular con una nota de ajuste.';
    fixture.componentInstance.openDetail(
      doc({
        fiscal_outcome: 'accepted',
        actions: {
          can_edit: false,
          can_correct: false,
          can_transmit: false,
          void_blocked_reason: reason,
        },
      }),
    );
    await fixture.whenStable();
    const buttons = Array.from(document.querySelectorAll('button'));
    const button = buttons.find((b) => b.textContent?.trim() === 'Anular');
    expect(button?.disabled).toBeTrue();
    expect(document.body.textContent).toContain(reason);
    expect(
      buttons.some((b) => b.textContent?.trim() === 'Descargar PDF'),
    ).toBeTrue();
  });

  describe('nota de ajuste (QUI-1381)', () => {
    const accepted = doc({ fiscal_outcome: 'accepted' });
    const preview: VendorSupportAdjustmentPreview = {
      ...adjustments().remaining,
      version: 'approved:0:0:0',
      withholdings: [],
      remaining: { ...adjustments().remaining, total: '0.00' },
      refund_due: '100000.00',
      accounting: [{ account: '220505 Nacionales', debit: '100000.00', credit: '0.00' }],
      closed_declarations: [
        {
          id: 4,
          declaration_type: 'vat',
          period_start: '2026-11-01T00:00:00.000Z',
          period_end: '2026-11-30T00:00:00.000Z',
        },
      ],
    };

    async function openModal(current = adjustments()) {
      const fixture = TestBed.createComponent(
        VendorSupportAdjustmentModalComponent,
      );
      fixture.componentRef.setInput('document', accepted);
      fixture.componentRef.setInput('adjustments', current);
      fixture.componentRef.setInput('isOpen', true);
      await fixture.whenStable();
      return fixture;
    }

    it('un aceptado la ofrece y muestra sus notas, lo pendiente y el motivo', async () => {
      api.getVendorSupportAdjustments.and.returnValue(
        of(
          adjustments({
            open_note_id: 92,
            notes: [
              note(),
              note({
                id: 92,
                document_number: 'NASV2',
                outcome: 'rejected',
                error_message: 'Regla NSBG04',
              }),
            ],
          }),
        ),
      );
      const fixture = await render();
      fixture.componentInstance.openDetail(accepted);
      await fixture.whenStable();
      const shown = document.body.textContent ?? '';
      expect(shown).toContain('Corregir nota de ajuste');
      expect(shown).toContain('Por pagar');
      expect(shown).toContain('NASV2');
      expect(shown).toContain('Regla NSBG04');
    });

    it('si falta la numeración, dice qué hacer y no deja continuar', async () => {
      const blocked_reason = 'Falta la numeración de las notas de ajuste.';
      api.getVendorSupportAdjustments.and.returnValue(
        of(adjustments({ blocked_reason })),
      );
      const fixture = await render();
      fixture.componentInstance.openDetail(accepted);
      await fixture.whenStable();
      const button = Array.from(document.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === 'Nota de ajuste',
      );
      expect(button?.disabled).toBeTrue();
      expect(document.body.textContent).toContain(blocked_reason);
    });

    it('sin motivo o por más de lo que queda no continúa', async () => {
      const { componentInstance: modal } = await openModal();
      expect(modal.canContinue()).toBeFalse();
      modal.reason.set('Descuento acordado');
      expect(modal.canContinue()).toBeTrue();
      modal.type.set('partial');
      modal.concept.set('3');
      expect(modal.canContinue()).toBeFalse();
      modal.setAmount(0, 100000.01);
      expect(modal.canContinue()).toBeFalse();
      modal.setAmount(0, 500);
      expect(modal.canContinue()).toBeTrue();
    });

    it('antes de enviar muestra lo que cambia; dos toques envían una vez', async () => {
      api.previewVendorSupportAdjustment.and.returnValue(of(preview));
      const pending = new Subject<VendorSupportAdjustments>();
      api.sendVendorSupportAdjustment.and.returnValue(pending);
      const fixture = await openModal();
      const modal = fixture.componentInstance;
      modal.reason.set('Compra que no se realizó');
      await modal.review();
      await fixture.whenStable();
      expect(api.sendVendorSupportAdjustment).not.toHaveBeenCalled();
      const shown = document.body.textContent ?? '';
      expect(shown).toContain('El proveedor debe devolver $100000');
      expect(shown).toContain('IVA del 01/11/2026 al 30/11/2026');
      expect(shown).toContain('220505 Nacionales');
      expect(shown).not.toContain('Queda por pagar');

      const sends = [modal.send(), modal.send()];
      pending.next(adjustments());
      pending.complete();
      await Promise.all(sends);
      expect(api.sendVendorSupportAdjustment).toHaveBeenCalledOnceWith(7, {
        type: 'void',
        reason: 'Compra que no se realizó',
        version: 'approved:0:0:0',
      });
      expect(modal.isOpen()).toBeFalse();
    });

    it('sin pagar, muestra cuánto queda por pagar después de las retenciones', async () => {
      api.previewVendorSupportAdjustment.and.returnValue(
        of({
          ...preview,
          refund_due: null,
          remaining: { ...preview.remaining, total: '90000.00', net_amount: '80500.00' },
        }),
      );
      const fixture = await openModal();
      fixture.componentInstance.reason.set('Descuento acordado');
      await fixture.componentInstance.review();
      await fixture.whenStable();
      expect(document.body.textContent).toMatch(/Queda por pagar\s*\$80500/);
    });

    it('avisa que el mes de la nota ya se declaró sin ella', async () => {
      api.getVendorSupportAdjustments.and.returnValue(
        of(
          adjustments({
            notes: [
              note({
                outcome: 'uncertain',
                issue_date: '2026-11-30',
                missed_declarations: preview.closed_declarations,
              }),
            ],
          }),
        ),
      );
      const fixture = await render();
      fixture.componentInstance.openDetail(accepted);
      await fixture.whenStable();
      const shown = document.body.textContent ?? '';
      expect(shown).toContain('ya se declaró sin ella');
      expect(shown).toContain('IVA del 01/11/2026 al 30/11/2026');
    });

    it('avisa que el asiento quedó en otro mes porque el de la nota estaba cerrado', async () => {
      api.getVendorSupportAdjustments.and.returnValue(
        of(
          adjustments({
            notes: [note({ issue_date: '2026-12-31', moved_entry_date: '2027-01-03' })],
          }),
        ),
      );
      const fixture = await render();
      fixture.componentInstance.openDetail(accepted);
      await fixture.whenStable();
      expect(document.body.textContent).toContain(
        'La contabilidad de 31/12/2026 ya estaba cerrada: el asiento quedó con fecha 03/01/2027.',
      );
    });

    it('marcar pagado pregunta si hay una nota sin respuesta de la DIAN', async () => {
      const { componentInstance: view } = await render();
      api.getVendorSupportAdjustments.and.returnValue(
        of(adjustments({ notes: [note({ outcome: 'uncertain' })] })),
      );
      dialog.confirm.and.resolveTo(false);
      await view.run('mark-paid', accepted);
      expect(dialog.confirm).toHaveBeenCalledTimes(1);
      expect(api.runVendorSupportDocumentAction).not.toHaveBeenCalled();

      dialog.confirm.calls.reset();
      api.getVendorSupportAdjustments.and.returnValue(of(adjustments({ notes: [note()] })));
      api.runVendorSupportDocumentAction.and.returnValue(of({} as never));
      api.getVendorSupportDocument.and.returnValue(of(accepted));
      await view.run('mark-paid', accepted);
      expect(dialog.confirm).not.toHaveBeenCalled();
      expect(api.runVendorSupportDocumentAction).toHaveBeenCalledOnceWith(7, 'mark-paid');
    });

    it('aceptada sin asiento: avisa que falta la contabilidad en vez de dar todo por hecho', async () => {
      const missing = adjustments({
        notes: [note({ type: 'void', entry_missing: true })],
      });
      api.getVendorSupportAdjustments.and.returnValue(of(missing));
      api.runVendorSupportAdjustmentAction.and.returnValue(of(missing));
      const fixture = await render();
      const view = fixture.componentInstance;
      view.openDetail(accepted);
      await fixture.whenStable();
      expect(document.body.textContent).toContain(
        'Falta registrarla en la contabilidad.',
      );
      await view.onAdjusted(missing);
      expect(toast.warning).toHaveBeenCalledOnceWith(
        jasmine.stringContaining('quedó anulado'),
        'Falta registrarla en la contabilidad',
      );
      await view.runNote('post-note', missing.notes[0], accepted);
      expect(toast.warning).toHaveBeenCalledTimes(2);
      expect(toast.success).not.toHaveBeenCalled();
    });

    it('descartar una rechazada pregunta primero', async () => {
      const rejected = note({ outcome: 'rejected' });
      api.runVendorSupportAdjustmentAction.and.returnValue(
        of(adjustments({ notes: [note({ outcome: 'cancelled' })] })),
      );
      const { componentInstance: view } = await render();
      dialog.confirm.and.resolveTo(false);
      await view.runNote('discard-note', rejected, accepted);
      expect(api.runVendorSupportAdjustmentAction).not.toHaveBeenCalled();
      expect(view.busy()).toBeNull();
      dialog.confirm.and.resolveTo(true);
      await view.runNote('discard-note', rejected, accepted);
      expect(api.runVendorSupportAdjustmentAction).toHaveBeenCalledOnceWith(7, 91, 'discard');
      expect(toast.success).toHaveBeenCalled();
    });

    it('si cambió en otro equipo, vuelve a pedir la revisión', async () => {
      api.previewVendorSupportAdjustment.and.returnValue(of(preview));
      api.sendVendorSupportAdjustment.and.returnValue(
        throwError(() => ({ error: { message: 'Cambió mientras lo revisabas.' } })),
      );
      const { componentInstance: modal } = await openModal();
      modal.reason.set('Compra que no se realizó');
      await modal.review();
      await modal.send();
      expect(modal.preview()).toBeNull();
      expect(modal.errorMessage()).toContain('Cambió mientras');
      expect(modal.isOpen()).toBeTrue();
    });

    it('la rechazada sale llena para corregirla', async () => {
      const { componentInstance: modal } = await openModal(
        adjustments({
          open_note_id: 91,
          notes: [note({ outcome: 'rejected' })],
        }),
      );
      expect(modal.title()).toBe('Corregir nota de ajuste NASV1');
      expect(modal.type()).toBe('partial');
      expect(modal.concept()).toBe('3');
      expect(modal.amounts()).toEqual({ 0: 500 });
    });

    it('una por confirmar no se muestra como aceptada ni rechazada', async () => {
      const uncertain = note({ outcome: 'uncertain' });
      api.runVendorSupportAdjustmentAction.and.returnValue(
        of(adjustments({ notes: [uncertain] })),
      );
      const { componentInstance: view } = await render();
      await view.runNote('confirm', uncertain, accepted);
      expect(api.runVendorSupportAdjustmentAction).toHaveBeenCalledOnceWith(
        7,
        91,
        'confirm',
      );
      expect(toast.warning).toHaveBeenCalled();
      expect(toast.success).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
    });
  });

  describe('formulario', () => {
    async function openForm(document: VendorSupportDocument | null) {
      const fixture = TestBed.createComponent(
        VendorSupportDocumentFormModalComponent,
      );
      fixture.componentRef.setInput('document', document);
      fixture.componentRef.setInput('isOpen', true);
      await fixture.whenStable();
      return fixture.componentInstance;
    }

    it('no guarda si faltan datos obligatorios del proveedor', async () => {
      const form = await openForm(null);
      await form.submit();
      expect(api.saveVendorSupportDocument).not.toHaveBeenCalled();
      expect(form.errorMessage()).toContain('Falta: el número de documento, el nombre');
    });

    it('fuera de Colombia pide la ciudad escrita y no el municipio', async () => {
      const form = await openForm(null);
      const { controls } = form.form;
      expect(controls.vendor_city_code.invalid).toBeTrue();
      controls.vendor_country_code.setValue('US');
      expect(controls.vendor_city_code.valid).toBeTrue();
      expect(controls.vendor_city_name.invalid).toBeTrue();
      expect(controls.vendor_document_type.value).toBe('50');
    });

    it('acepta letras en el documento extranjero y no en el NIT', async () => {
      api.saveVendorSupportDocument.and.returnValue(of(doc()));
      const form = await openForm(doc({ status: 'pending' }));
      const { controls } = form.form;
      controls.vendor_nit.setValue('AB-123456');
      expect(controls.vendor_nit.invalid).toBeTrue();
      controls.vendor_document_type.setValue('41');
      expect(controls.vendor_nit.valid).toBeTrue();
      controls.vendor_nit.setValue('ab-123456');
      await form.submit();
      const [payload] = api.saveVendorSupportDocument.calls.mostRecent().args;
      expect(payload.vendor_nit).toBe('AB123456');
      expect(payload.vendor_nit_dv).toBeNull();
    });

    it('pide 6 dígitos de código postal solo en Colombia', async () => {
      const form = await openForm(null);
      const { controls } = form.form;
      controls.vendor_postal_code.setValue('0500');
      expect(controls.vendor_postal_code.invalid).toBeTrue();
      controls.vendor_postal_code.setValue('050021');
      expect(controls.vendor_postal_code.valid).toBeTrue();
      controls.vendor_country_code.setValue('US');
      controls.vendor_postal_code.setValue('SW1A 1AA');
      expect(controls.vendor_postal_code.valid).toBeTrue();
    });

    it('exige el código postal a un residente y no a un no residente (QUI-1549)', async () => {
      const form = await openForm(doc({ vendor_postal_code: null }));
      const { controls } = form.form;
      expect(form.postalCodeRequired()).toBeTrue();
      expect(controls.vendor_postal_code.invalid).toBeTrue();
      controls.vendor_document_type.setValue('41');
      expect(form.postalCodeRequired()).toBeFalse();
      expect(controls.vendor_postal_code.valid).toBeTrue();
      controls.vendor_document_type.setValue('31');
      expect(controls.vendor_postal_code.invalid).toBeTrue();
    });

    it('ofrece solo los documentos que la DIAN admite según la residencia', async () => {
      const form = await openForm(null);
      const types = () => form.documentTypeOptions().map((o) => o.value);
      expect(types()).toEqual(['31', '22', '21', '41', '42', '47']);
      expect(form.documentTypeHelp()).toContain('RUT');
      form.form.controls.vendor_country_code.setValue('US');
      expect(types()).toEqual(['22', '21', '41', '42', '47', '50']);
      expect(form.documentTypeHelp()).toContain('no residente');
      form.form.controls.vendor_country_code.setValue('CO');
      expect(form.form.controls.vendor_document_type.value).toBe('31');
    });

    it('la vista previa trunca al centavo, igual que el servidor', async () => {
      const form = await openForm(
        doc({
          status: 'pending',
          items: [
            { description: 'a', quantity: 1.5, unit_price: 33.33 },
            { description: 'b', quantity: 1.15, unit_price: 100 },
          ],
        }),
      );
      expect(form.totals().subtotal).toBe(164.99);
    });

    it('muestra y deja quitar una retención guardada que ya no está vigente', async () => {
      const form = await openForm(
        doc({
          status: 'pending',
          withholdings: [{ concept_id: 5, name: 'Servicios', amount: 4000 }],
        }),
      );
      expect(form.withholdings()).toEqual([
        jasmine.objectContaining({
          id: 5,
          name: 'Servicios (ya no disponible, quítala)',
        }),
      ]);
      form.removeWithholding(5);
      expect(form.withholdings()).toEqual([]);
      expect(form.totals().payable).toBe(100000);
    });

    it('calcula retenciones y lo que se paga al proveedor', async () => {
      api.listWithholdingConcepts.and.returnValue(
        of([
          {
            id: 9,
            code: 'HON',
            name: 'Honorarios',
            rate: 0.1,
            withholding_type: 'retefuente',
          },
        ]),
      );
      const form = await openForm(doc({ status: 'pending' }));
      form.form.controls.tax_rate.setValue(19);
      form.withholdingPick.setValue(9);
      expect(form.totals()).toEqual({
        subtotal: 100000,
        tax: 19000,
        total: 119000,
        payable: 109000,
      });
      expect(form.withholdingPick.value).toBeNull();
    });

    it('avisa si la compra no llega a la base mínima, sin quitar la retención', async () => {
      api.listWithholdingConcepts.and.returnValue(
        of([
          {
            id: 9,
            code: 'COM',
            name: 'Compras',
            rate: 0.025,
            withholding_type: 'retefuente',
            min_base: 500000,
          },
        ]),
      );
      const form = await openForm(doc({ status: 'pending' }));
      form.withholdingPick.setValue(9);
      expect(form.withholdings()[0]).toEqual(
        jasmine.objectContaining({ amount: 2500, min_base: 500000 }),
      );
      form.items.at(0).controls.unit_price.setValue(250000);
      expect(form.withholdings()[0].min_base).toBeUndefined();
    });

    it('al corregir un rechazado bloquea los valores y guarda los datos nuevos', async () => {
      api.saveVendorSupportDocument.and.returnValue(of(doc()));
      const form = await openForm(doc({ fiscal_outcome: 'rejected' }));
      expect(form.items.at(0).controls.unit_price.disabled).toBeTrue();
      expect(form.form.controls.account_code.disabled).toBeTrue();
      form.form.controls.vendor_address.setValue('Carrera 9 # 10-11');
      await form.submit();
      const [payload, id] =
        api.saveVendorSupportDocument.calls.mostRecent().args;
      expect(id).toBe(7);
      expect(payload.vendor_address).toBe('Carrera 9 # 10-11');
      expect(payload.items).toEqual([
        { description: 'Diseño', quantity: 2, unit_price: 50000 },
      ]);
      expect(payload.account_code).toBe('511095');
    });
  });
});
