import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ErrorCodes } from '../../../../common/errors/error-codes';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import { AiPoolService } from '../../subscriptions/services/ai-pool.service';
import { localCivil, resolveStoreTimezone, zonedWallClockToUtc } from '../../../../common/utils/store-timezone.util';
import { PaymentMatchingService } from '../services/payment-matching.service';
import {
  AI_VERDICT_LABELS,
  AiComparisonRow,
  AiVerdict,
  PAYMENT_AI_LIMITS,
  ReceiptReading,
  parseValidatableRef,
} from '../payment-validation.types';
import { EMPTY_REUSE, ReuseSummary, compareReceipt, jobIdFor } from './payment-ai-signals';
import { PaymentAiOrchestratorService } from './payment-ai-orchestrator.service';
import { PaymentAiQueueService } from './payment-ai-queue.service';
import { PaymentReceiptSourceService } from './payment-receipt-source.service';

export type PaymentAiUiStatus = 'disabled' | 'pending' | 'read' | 'unread' | 'no_balance' | 'no_receipt';

export interface PaymentAiView {
  enabled: boolean;
  status: PaymentAiUiStatus;
  analyzed_at: string | null;
  engine: { vision: 'primary' | 'fallback' | null; classifier: 'primary' | 'fallback' | 'rules_only' | null };
  receipt: ReceiptReading | null;
  comparison: AiComparisonRow[];
  verdict: { value: AiVerdict; label: string; confidence: number; explanation: string } | null;
  reuse: { reused: boolean; matches: Array<{ ref: string; reason: 'same_image' | 'same_reference_amount' }> };
  can_reanalyze: boolean;
}

interface Row {
  kind: string;
  status: string;
  attempts: number;
  engine_path: string | null;
  result: unknown;
  verdict: string | null;
  confidence: unknown;
  explanation: string | null;
  completed_at: Date | null;
}

const EMPTY_VIEW = (enabled: boolean, status: PaymentAiUiStatus): PaymentAiView => ({
  enabled,
  status,
  analyzed_at: null,
  engine: { vision: null, classifier: null },
  receipt: null,
  comparison: [],
  verdict: null,
  reuse: { reused: false, matches: [] },
  can_reanalyze: false,
});

/**
 * Lecturas de la IA para la UI y «Volver a analizar» (QUI-1197 F4, H13, H14).
 * Todo con `StorePrismaService`: solo ve datos de la tienda del contexto.
 */
@Injectable()
export class PaymentAiQueryService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly matching: PaymentMatchingService,
    private readonly receipts: PaymentReceiptSourceService,
    private readonly pool: AiPoolService,
    private readonly queue: PaymentAiQueueService,
    private readonly orchestrator: PaymentAiOrchestratorService,
  ) {}

  private storeId(): number {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return storeId;
  }

  /** GET payments/:ref/ai */
  async get(ref: string): Promise<PaymentAiView> {
    const parsed = parseValidatableRef(ref);
    const settings = await this.matching.getSettings();
    const enabled = settings.enabled && settings.ai_enabled;
    if (!enabled) return EMPTY_VIEW(false, 'disabled');

    const receipt = await this.receipts.load(parsed);
    if (!receipt.key) return EMPTY_VIEW(true, 'no_receipt');

    const rows = (await this.prisma.payment_ai_analyses.findMany({
      where: {
        source_type: parsed.source_type,
        source_id: parsed.source_id,
        kind: { in: ['receipt_read', 'classification'] },
        ...(receipt.uploaded_at ? { created_at: { gte: receipt.uploaded_at } } : {}),
      },
      orderBy: { id: 'desc' },
      take: 30,
    })) as unknown as Row[];

    const latestRead = rows.find((r) => r.kind === 'receipt_read') ?? null;
    const doneRead = rows.find((r) => r.kind === 'receipt_read' && r.status === 'done') ?? null;
    const latestCls = rows.find((r) => r.kind === 'classification') ?? null;
    const doneCls = rows.find((r) => r.kind === 'classification' && r.status === 'done') ?? null;
    // Veredicto y camino del clasificador de la MISMA fila (H13 r1): la última
    // terminada; mientras un análisis nuevo corre se sigue mostrando la anterior.
    const inFlight = latestCls?.status === 'pending' || latestCls?.status === 'running';
    const shownCls = inFlight ? doneCls : latestCls;

    const view = EMPTY_VIEW(true, this.statusOf(latestRead));
    // Solo pagos por validar (H8 r1): reanalizar uno validado o cobrado gasta saldo sin servir.
    view.can_reanalyze = await this.matching.isPendingValidation(ref);

    let reading: ReceiptReading | null = null;
    let reuse: ReuseSummary = EMPTY_REUSE;
    if (doneRead) {
      const stored = this.orchestrator.readStored(doneRead as never);
      reading = stored.reading;
      reuse = stored.reuse;
      view.receipt = reading;
      view.reuse = { reused: reuse.reused, matches: reuse.matches };
      view.engine.vision = doneRead.engine_path === 'primary' || doneRead.engine_path === 'fallback' ? doneRead.engine_path : null;
    } else if (latestRead) {
      // Sin lectura igual se avisa si el mismo archivo ya se usó en otro pago (H5 r1).
      reuse = this.orchestrator.readStored(latestRead as never).reuse;
      view.reuse = { reused: reuse.reused, matches: reuse.matches };
    }
    if (shownCls) {
      const path = shownCls.engine_path;
      view.engine.classifier = path === 'primary' || path === 'fallback' || path === 'rules_only' ? path : null;
    }
    const clsResult = (shownCls?.result ?? null) as { comparison?: AiComparisonRow[] } | null;
    if (clsResult?.comparison?.length) {
      view.comparison = clsResult.comparison;
    } else if (reading) {
      // Sin análisis todavía: solo comprobante contra pago registrado.
      const payment = await this.matching.loadMatchablePayment(ref);
      view.comparison = compareReceipt(
        reading,
        {
          amount: payment.amount,
          registered_at: payment.registered_at,
          customer_name: payment.customer_name,
          receipt_reference: payment.receipt_reference ?? null,
          destination_account_last4: null,
          bank: null,
        },
        null,
        await resolveStoreTimezone(this.prisma, this.storeId()),
      ).rows;
    }
    if (shownCls?.status === 'done' && shownCls.verdict && (shownCls.verdict as AiVerdict) in AI_VERDICT_LABELS) {
      const value = shownCls.verdict as AiVerdict;
      view.verdict = {
        value,
        label: AI_VERDICT_LABELS[value],
        confidence: Number(shownCls.confidence ?? 0),
        explanation: shownCls.explanation ?? '',
      };
    }
    const times = [doneRead?.completed_at, shownCls?.completed_at].filter((d): d is Date => !!d).map((d) => d.getTime());
    view.analyzed_at = times.length ? new Date(Math.max(...times)).toISOString() : null;
    return view;
  }

  private statusOf(read: Row | null): PaymentAiUiStatus {
    if (!read) return 'pending';
    switch (read.status) {
      case 'done':
        return 'read';
      case 'no_balance':
        return 'no_balance';
      case 'failed':
        // Con intentos por gastar el trabajo sigue reintentando.
        return read.attempts >= PAYMENT_AI_LIMITS.job_attempts ? 'unread' : 'pending';
      case 'skipped':
        return 'unread';
      default:
        return 'pending';
    }
  }

  /** POST payments/:ref/ai/reanalyze: cobra de nuevo, con confirmación. */
  async reanalyze(ref: string, confirm: boolean | undefined): Promise<{ status: 'pending' | 'no_balance' }> {
    const parsed = parseValidatableRef(ref);
    const storeId = this.storeId();
    const settings = await this.matching.getSettings();
    if (!settings.enabled || !settings.ai_enabled) throw new VendixHttpException(ErrorCodes.PAYVAL_AI_DISABLED);
    if (confirm !== true) throw new VendixHttpException(ErrorCodes.PAYVAL_AI_CONFIRM_REQUIRED);
    if (!(await this.matching.isPendingValidation(ref))) {
      throw new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_NOT_PENDING);
    }
    const receipt = await this.receipts.load(parsed);
    if (!receipt.key) throw new VendixHttpException(ErrorCodes.PAYVAL_AI_NO_RECEIPT);

    const decision = await this.pool.check(storeId);
    if (!decision.allowed) return { status: 'no_balance' };

    const nonce = PaymentAiOrchestratorService.newNonce();
    await this.queue.enqueue(
      {
        kind: 'payment',
        store_id: storeId,
        organization_id: RequestContextService.getOrganizationId() ?? null,
        ref,
        manual: true,
        nonce,
        requested_by: RequestContextService.getUserId() ?? null,
      },
      jobIdFor(storeId, `pay:${parsed.source_type}:${parsed.source_id}:manual:${nonce}`),
    );
    return { status: 'pending' };
  }

  /** GET assistant/ai-usage: saldo del pool y consumo del mes de ESTA tienda. */
  async usage() {
    const storeId = this.storeId();
    const settings = await this.matching.getSettings();
    const [status, decision] = await Promise.all([this.pool.getStatus(storeId), this.pool.check(storeId)]);

    // Mes calendario en la zona de la tienda (H9 r1): 1.º 00:00 locales.
    const tz = await resolveStoreTimezone(this.prisma, storeId);
    const now = localCivil(new Date(), tz);
    const from = zonedWallClockToUtc(now.year, now.month, 1, 0, 0, 0, 0, tz);
    const grouped = (await this.prisma.payment_assistant_ai_usage.groupBy({
      by: ['kind'],
      where: { created_at: { gte: from } },
      _count: { _all: true },
      _sum: { tokens: true },
    })) as unknown as Array<{ kind: string; _count: { _all: number }; _sum: { tokens: number | null } }>;
    const count = (kind: string) => grouped.find((g) => g.kind === kind)?._count._all ?? 0;

    return {
      enabled: settings.enabled && settings.ai_enabled,
      balance: {
        allowed: decision.allowed,
        level: status?.level ?? null,
        paused_until: decision.blockedBy?.resets_at ?? status?.paused_until ?? null,
        message: decision.message ?? decision.warning ?? null,
        tier_label: status?.tier_label ?? null,
        windows: status?.windows ?? [],
      },
      month: {
        from: from.toISOString(),
        receipt_reads: count('receipt_read'),
        analyses: count('analysis'),
        notice_parses: count('notice_parse'),
        tokens: grouped.reduce((sum, g) => sum + (g._sum.tokens ?? 0), 0),
      },
    };
  }
}
