import { Injectable } from '@nestjs/common';

import { OrganizationPrismaService } from '../../../prisma/services/organization-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { FiscalGateService } from '@common/services/fiscal-gate.service';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { OrgAccountingScopeService } from '../accounting/org-accounting-scope.service';
import { OrgStoreOperationsGate } from '../accounting/org-store-operations.gate';
import { PlanEmissionGateService } from '../../store/subscriptions/services/plan-emission-gate.service';
import { InvoicingService } from '../../store/invoicing/invoicing.service';
import { InvoiceFlowService } from '../../store/invoicing/invoice-flow/invoice-flow.service';
import { CreditNotesService } from '../../store/invoicing/credit-notes/credit-notes.service';
import { ManualInvoiceEmissionService } from '../../store/invoicing/manual-invoice-emission.service';
import {
  OrgCreateCreditNoteDto,
  OrgCreateDebitNoteDto,
  OrgCreateInvoiceDto,
} from './dto/org-invoicing-operations.dto';
import { CreateInvoiceDto } from '../../store/invoicing/dto/create-invoice.dto';

/** Document types the organization issues from «Documentos soporte» (DT-12). */
export const ORG_SUPPORT_DOCUMENT_TYPES = [
  'support_document',
  'support_adjustment_note',
] as const;

type OrgStore = { id: number; name: string };

/**
 * F7a · operating invoicing from the organization panel (F7-R1, R3, R4, R9, R10).
 *
 * One pattern for every write:
 *   1. The store (or the document, and through it its store) is read with the
 *      organization-scoped client filtered by the token's `organization_id`.
 *      A store or document of another organization is a 404 that does not
 *      reveal it exists (F7-R1). `withoutScope` is never used.
 *   2. The store-side service runs inside a CLONED child context pinned to
 *      that store (`runInChildStoreContext`, T7.0). Numbering (F8 resolution
 *      per establishment), the plan gate (F2, the issuing store's plan — R5),
 *      the fiscal area and every invariant stay where they already live; this
 *      service duplicates none of them.
 */
@Injectable()
export class OrgInvoicingOperationsService {
  constructor(
    private readonly orgPrisma: OrganizationPrismaService,
    private readonly fiscalGate: FiscalGateService,
    private readonly invoicing: InvoicingService,
    private readonly invoiceFlow: InvoiceFlowService,
    private readonly creditNotes: CreditNotesService,
    private readonly manualEmission: ManualInvoiceEmissionService,
    private readonly storeGate: OrgStoreOperationsGate,
    private readonly planGate: PlanEmissionGateService,
  ) {}

  /** `POST organization/invoicing/invoices` — sales/export/POS documents. */
  async createInvoice(dto: OrgCreateInvoiceDto) {
    if ((ORG_SUPPORT_DOCUMENT_TYPES as readonly string[]).includes(dto.invoice_type)) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_CREATE_001,
        'Los documentos soporte se crean desde «Documentos soporte».',
      );
    }
    return this.createInStore(dto);
  }

  /** `POST organization/invoicing/support-documents` (DT-12). */
  async createSupportDocument(dto: OrgCreateInvoiceDto) {
    if (!(ORG_SUPPORT_DOCUMENT_TYPES as readonly string[]).includes(dto.invoice_type)) {
      throw new VendixHttpException(
        ErrorCodes.INVOICING_CREATE_001,
        'Elige «Documento soporte» o «Nota de ajuste al documento soporte».',
      );
    }
    return this.createInStore(dto);
  }

  /**
   * `POST organization/invoicing/invoices/:id/send`: numbers a draft (the
   * F8 resolution of its store; without one → INVOICING_RESOLUTION_ESTABLISHMENT_002
   * before any number is used) and transmits it. Errors propagate as in the
   * store's `validate` + `send` buttons, so the plan denial reaches the user.
   */
  async send(invoiceId: number) {
    return this.inInvoiceStore(invoiceId, async (invoice, store) => {
      await this.assertInvoicingArea(store);
      await this.invoicing.assertPersistedAcquirerEmail(invoice.id);
      if (invoice.status === 'draft') {
        await this.invoiceFlow.validate(invoice.id);
      }
      return this.invoiceFlow.send(invoice.id);
    });
  }

  /** `GET organization/invoicing/invoices/:id/refund-options` (QUI-1370). */
  async refundOptions(invoiceId: number) {
    return this.inInvoiceStore(invoiceId, () => this.creditNotes.getRefundOptions(invoiceId));
  }

  /** `POST organization/invoicing/invoices/:id/credit-notes` (DT-9). */
  async createCreditNote(invoiceId: number, dto: OrgCreateCreditNoteDto) {
    return this.inInvoiceStore(invoiceId, () =>
      this.creditNotes.createCreditNote({ ...dto, related_invoice_id: invoiceId }),
    );
  }

  /** `POST organization/invoicing/invoices/:id/debit-notes` (DT-9). */
  async createDebitNote(invoiceId: number, dto: OrgCreateDebitNoteDto) {
    return this.inInvoiceStore(invoiceId, () =>
      this.creditNotes.createDebitNote({ ...dto, related_invoice_id: invoiceId }),
    );
  }

  /** `PATCH …/invoices/:id/accept` — DIAN event: asks the store's plan (R9). */
  async accept(invoiceId: number) {
    return this.inInvoiceStore(invoiceId, async (invoice, store) => {
      await this.assertInvoicingArea(store);
      return this.invoiceFlow.accept(invoice.id);
    });
  }

  /**
   * `PATCH …/invoices/:id/reject` — DIAN event: asks the store's plan (R9,
   * F7-R4). The store's `reject` does not ask it, so the organization rail
   * checks the issuing store's plan explicitly before rejecting.
   */
  async reject(invoiceId: number) {
    return this.inInvoiceStore(invoiceId, async (invoice, store) => {
      await this.assertInvoicingArea(store);
      await this.planGate.assertIncludes('invoicing', {
        organization_id: this.requireOrgId(),
        store_id: store.id,
      });
      return this.invoiceFlow.reject(invoice.id);
    });
  }

  // ── internals ──────────────────────────────────────────────────────────

  private async createInStore(dto: OrgCreateInvoiceDto) {
    const { store_id, ...rest } = dto;
    const storeDto = rest as CreateInvoiceDto;
    const store = await this.findOwnStore(store_id);
    await this.storeGate.assertStoreOperable(store.id);
    return OrgAccountingScopeService.runInChildStoreContext(store.id, async () => {
      const options = { require_acquirer_email: storeDto.emit_immediately === true };
      const { invoice, replayed } = storeDto.client_request_id
        ? await this.invoicing.createIdempotently(storeDto, options)
        : { invoice: await this.invoicing.create(storeDto, options), replayed: false };

      if (replayed) {
        return { invoice: { ...invoice, idempotency_replayed: true }, replayed, store };
      }
      if (storeDto.emit_immediately === true) {
        await this.assertInvoicingArea(store);
        const { invoice: emitted, emission } = await this.manualEmission.emitCreated(invoice);
        return { invoice: { ...emitted, emission }, replayed, store };
      }
      return { invoice, replayed, store };
    });
  }

  /**
   * Reads the document with the organization-scoped client filtered by the
   * token's organization, then runs `fn` in its store's child context.
   */
  private async inInvoiceStore<T>(
    invoiceId: number,
    fn: (invoice: { id: number; status: string }, store: OrgStore) => Promise<T>,
  ): Promise<T> {
    const organization_id = this.requireOrgId();
    const invoice = await this.orgPrisma.invoices.findFirst({
      where: { id: invoiceId, organization_id },
      select: {
        id: true,
        status: true,
        store: { select: { id: true, name: true } },
      },
    });
    if (!invoice) {
      throw new VendixHttpException(ErrorCodes.INVOICING_FIND_001);
    }
    const store: OrgStore = { id: invoice.store.id, name: invoice.store.name };
    // Same subscription gate the store panel applies to every write (B2).
    await this.storeGate.assertStoreOperable(store.id);
    return OrgAccountingScopeService.runInChildStoreContext(store.id, () =>
      fn({ id: invoice.id, status: String(invoice.status) }, store),
    );
  }

  private async findOwnStore(storeId: number): Promise<OrgStore> {
    const organization_id = this.requireOrgId();
    const store = await this.orgPrisma.stores.findFirst({
      where: { id: storeId, organization_id },
      select: { id: true, name: true },
    });
    if (!store) {
      // Same answer whether the store does not exist or belongs to another org.
      throw new VendixHttpException(
        ErrorCodes.ORG_STORE_001,
        'No encontramos ese establecimiento en tu organización.',
      );
    }
    return store;
  }

  /**
   * The store rail protects these actions with `ModuleFlowGuard`, which reads
   * the store from the request; from the organization the store is only known
   * here, so the same check runs explicitly for the chosen store.
   */
  private async assertInvoicingArea(store: OrgStore): Promise<void> {
    const enabled = await this.fiscalGate.isAreaEnabled(
      this.requireOrgId(),
      store.id,
      'invoicing',
    );
    if (!enabled) {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_AREA_INACTIVE,
        `El área fiscal "Facturación" no está activa para la tienda ${store.name}. Actívala en el asistente fiscal antes de emitir.`,
        { area: 'invoicing' },
      );
    }
  }

  private requireOrgId(): number {
    const orgId = RequestContextService.getOrganizationId();
    if (!orgId) {
      throw new VendixHttpException(ErrorCodes.ORG_STORE_001);
    }
    return orgId;
  }
}
