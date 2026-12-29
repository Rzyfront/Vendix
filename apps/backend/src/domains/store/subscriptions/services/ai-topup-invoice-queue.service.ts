import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import {
  AI_TOPUP_INVOICE_DUE_EVENT,
  AI_TOPUP_INVOICING_SETTINGS_KEY,
  AI_TOPUP_VAT_TREATMENTS,
  AiTopupVatTreatment,
} from '../config/ai-topup.config';
import type { BillingProfileDto } from '../dto/billing-profile.dto';
import { SubscriptionBillingProfileService } from './subscription-billing-profile.service';

export interface AiTopupInvoicingSettings {
  enabled: boolean;
  vat: AiTopupVatTreatment | null;
}

/** What the store sees of the invoice of a top-up. */
export interface AiTopupInvoiceView {
  /** `in_process`: Vendix is still issuing it. `credited`: returned payment. */
  status: 'in_process' | 'issued' | 'credited';
  number: string | null;
  credit_note_number: string | null;
}

/** Validator warnings that the platform rail treats as missing data. */
const REQUIRED_DATA_WARNINGS = new Set([
  'EMAIL_MISSING',
  'ADDRESS_REQUIRED',
  'ADDRESS_LINE_MISSING',
]);

/**
 * QUI-1502 — what the top-up itself knows about its invoice: that one is owed.
 * It only writes one row, in the transaction that credits or returns the
 * payment. Issuing, retrying and crediting is `AiTopupInvoicingService`.
 */
@Injectable()
export class AiTopupInvoiceQueueService {
  private readonly logger = new Logger(AiTopupInvoiceQueueService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly billingProfile: SubscriptionBillingProfileService,
    private readonly events: EventEmitter2,
  ) {}

  async getSettings(): Promise<AiTopupInvoicingSettings> {
    const row = await this.prisma.platform_settings.findUnique({
      where: { key: AI_TOPUP_INVOICING_SETTINGS_KEY },
    });
    const value = (row?.value ?? {}) as { enabled?: unknown; vat?: unknown };
    const vat = AI_TOPUP_VAT_TREATMENTS.find((v) => v === value.vat) ?? null;
    return { enabled: value.enabled === true && vat !== null, vat };
  }

  /**
   * Whether a top-up credited now gets its invoice by itself. If it cannot be
   * read the payment goes on: the top-up shows up in the list to decide.
   */
  async isOn(): Promise<boolean> {
    try {
      return (await this.getSettings()).enabled;
    } catch (error) {
      this.logger.error(
        `AI_TOPUP_INVOICE_SWITCH_UNREADABLE ${error instanceof Error ? error.message : error}`,
      );
      return false;
    }
  }

  /** Same transaction as the credit. The unique index keeps it at one row. */
  async owe(tx: Prisma.TransactionClient, topupId: number, now: Date): Promise<void> {
    await tx.ai_topup_invoices.createMany({
      data: [{ topup_id: topupId, state: 'pending', next_attempt_at: now }],
      skipDuplicates: true,
    });
  }

  /**
   * Same transaction as the return. Whatever was owed or issued is now to be
   * undone; the lease of an emission in flight is kept, so both never overlap.
   */
  async returned(tx: Prisma.TransactionClient, topupId: number, now: Date): Promise<boolean> {
    const { count } = await tx.ai_topup_invoices.updateMany({
      where: { topup_id: topupId, state: { in: ['pending', 'issued', 'attention'] } },
      data: {
        state: 'credit_pending',
        attempts: 0,
        next_attempt_at: now,
        last_error: null,
        updated_at: now,
      },
    });
    return count > 0;
  }

  /** After the commit: does not wait for the cron. Never throws. */
  announce(topupId: number): void {
    try {
      this.events.emit(AI_TOPUP_INVOICE_DUE_EVENT, { topupId });
    } catch (error) {
      this.logger.warn(
        `AI top-up invoice event failed topupId=${topupId}: ${error instanceof Error ? error.message : error}`,
      );
    }
  }

  // ── Fiscal data, before paying ────────────────────────────────────

  /** True when this store has to give its billing data before it can pay. */
  async needsBillingData(storeId: number): Promise<boolean> {
    if (!(await this.willInvoice())) return false;
    return (await this.missingData(await this.organizationOf(storeId))).length > 0;
  }

  /** Saves the data sent with the purchase and refuses to charge without it. */
  async requireBillingData(storeId: number, profile?: BillingProfileDto): Promise<void> {
    if (!(await this.willInvoice())) return;
    const organizationId = await this.organizationOf(storeId);
    if (profile) {
      await this.billingProfile.ensureCaptured(organizationId, profile, { required: true });
    }
    const missing = await this.missingData(organizationId);
    if (missing.length > 0) {
      throw new VendixHttpException(
        ErrorCodes.SUBSCRIPTION_FISCAL_001,
        `Necesitamos tus datos de facturación para emitir la factura de esta recarga. ${missing[0]}`,
        { field: 'billing_profile' },
      );
    }
  }

  private async willInvoice(): Promise<boolean> {
    return (await this.isOn()) && (await this.billingProfile.platformInvoicingLive());
  }

  private async missingData(organizationId: number): Promise<string[]> {
    const { blockers, warnings } =
      await this.billingProfile.evaluateEmitReadiness(organizationId);
    return [...blockers, ...warnings.filter((w) => REQUIRED_DATA_WARNINGS.has(w.code))].map(
      (finding) => finding.problem,
    );
  }

  private async organizationOf(storeId: number): Promise<number> {
    const store = await this.prisma.stores.findUnique({
      where: { id: storeId },
      select: { organization_id: true },
    });
    if (!store) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return store.organization_id;
  }

  // ── What the store sees ───────────────────────────────────────────

  async viewsFor(topupIds: number[]): Promise<Map<number, AiTopupInvoiceView>> {
    const views = new Map<number, AiTopupInvoiceView>();
    if (topupIds.length === 0) return views;
    const rows = await this.prisma.ai_topup_invoices.findMany({
      where: { topup_id: { in: topupIds }, state: { notIn: ['skipped', 'cancelled'] } },
    });
    const ids = rows.flatMap((r) => [r.transmission_id, r.credit_note_id]).filter((id) => id !== null);
    const accepted = new Map(
      ids.length === 0
        ? []
        : (
            await this.prisma.fiscal_transmissions.findMany({
              where: { id: { in: ids }, dian_status: 'accepted' },
              select: { id: true, document_number: true },
            })
          ).map((t) => [t.id, t.document_number] as const),
    );
    for (const row of rows) {
      const number = accepted.get(row.transmission_id ?? 0) ?? null;
      const credit = accepted.get(row.credit_note_id ?? 0) ?? null;
      views.set(row.topup_id, {
        status: credit ? 'credited' : number ? 'issued' : 'in_process',
        number,
        credit_note_number: credit,
      });
    }
    return views;
  }
}
