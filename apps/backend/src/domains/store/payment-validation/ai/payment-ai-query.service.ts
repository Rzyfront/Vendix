import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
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
import {
  EMPTY_REUSE,
  ReuseSummary,
  annotateRows,
  compareReceipt,
  jobIdFor,
  manualReadKey,
  rulesExplanation,
} from './payment-ai-signals';
import { PaymentAiOrchestratorService } from './payment-ai-orchestrator.service';
import { PaymentAiQueueService } from './payment-ai-queue.service';
import { PaymentReceiptSourceService } from './payment-receipt-source.service';

export type PaymentAiUiStatus = 'disabled' | 'pending' | 'read' | 'unread' | 'no_balance' | 'no_receipt';

export type PaymentAiAnalysisStatus = 'pending' | 'done' | 'failed' | 'no_balance';

export interface PaymentAiView {
  enabled: boolean;
  status: PaymentAiUiStatus;
  /**
   * Análisis (veredicto) de la lectura mostrada (H1 r2). `pending` mientras se
   * espera o corre: la UI sigue consultando aunque la lectura ya diga `read`.
   */
  analysis_status: PaymentAiAnalysisStatus | null;
  analyzed_at: string | null;
  engine: { vision: 'primary' | 'fallback' | null; classifier: 'primary' | 'fallback' | 'rules_only' | null };
  receipt: ReceiptReading | null;
  comparison: AiComparisonRow[];
  verdict: { value: AiVerdict; label: string; confidence: number | null; explanation: string } | null;
  /**
   * H2 r4: ambos modelos fallaron y el análisis quedó solo con reglas
   * (`analysis_status = 'failed'`): la explicación por reglas de esa fila.
   */
  rules_explanation: string | null;
  reuse: { reused: boolean; matches: Array<{ ref: string; reason: 'same_image' | 'same_reference_amount' }> };
  can_reanalyze: boolean;
  /** Solo con `status = 'unread'`: por qué no se leyó, en lenguaje simple y sin punto final (T153). */
  unread_reason: string | null;
  /** Un intento falló y hay otro en camino: la pantalla dice «Reintentando» (T154). */
  retrying: boolean;
}

/** Motivo visible por código. Nunca se muestra el código ni el mensaje del proveedor. */
const UNREAD_REASONS: Readonly<Record<string, string>> = Object.freeze({
  extraction_truncated: 'la lectura quedó incompleta',
  not_configured: 'la lectura con IA no está disponible en este momento',
  unsupported_file: 'el archivo no es una imagen o un PDF que podamos leer',
  receipt_too_large: 'el archivo es demasiado grande',
  unreadable: 'el archivo no se pudo abrir',
  enqueue_failed: 'no se pudo iniciar la lectura',
  interrupted: 'la lectura se interrumpió',
  too_old: `la lectura automática solo cubre comprobantes de los últimos ${PAYMENT_AI_LIMITS.auto_receipt_max_age_days} días`,
  already_resolved: 'el pago se resolvió antes de leerlo',
});
const UNREAD_REASON_DEFAULT = 'el servicio de lectura no respondió bien';

const ROW_SELECT = {
  kind: true,
  status: true,
  attempts: true,
  engine_path: true,
  result: true,
  verdict: true,
  confidence: true,
  explanation: true,
  error_code: true,
  manual: true,
  updated_at: true,
  completed_at: true,
} satisfies Prisma.payment_ai_analysesSelect;

type Row = Prisma.payment_ai_analysesGetPayload<{ select: typeof ROW_SELECT }>;

export const CONSISTENT_WITHOUT_NOTICE_LABEL = 'Consistente con el pago, sin aviso del banco';

const EMPTY_VIEW = (enabled: boolean, status: PaymentAiUiStatus): PaymentAiView => ({
  enabled,
  status,
  analysis_status: null,
  analyzed_at: null,
  engine: { vision: null, classifier: null },
  receipt: null,
  comparison: [],
  verdict: null,
  rules_explanation: null,
  reuse: { reused: false, matches: [] },
  can_reanalyze: false,
  unread_reason: null,
  retrying: false,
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

    const rows: Row[] = await this.prisma.payment_ai_analyses.findMany({
      where: {
        source_type: parsed.source_type,
        source_id: parsed.source_id,
        kind: { in: ['receipt_read', 'classification'] },
        ...(receipt.uploaded_at ? { created_at: { gte: receipt.uploaded_at } } : {}),
      },
      orderBy: { id: 'desc' },
      take: 30,
      select: ROW_SELECT,
    });

    // Filas de más nueva a más vieja. Un análisis pertenece a la lectura que tiene
    // debajo (H1 r2): el veredicto nunca se cruza con otra lectura ni con su fecha.
    const latestRead = rows.find((r) => r.kind === 'receipt_read') ?? null;
    const doneReadIdx = rows.findIndex((r) => r.kind === 'receipt_read' && r.status === 'done');
    const doneRead = doneReadIdx >= 0 ? rows[doneReadIdx] : null;
    const readCls = doneRead ? rows.slice(0, doneReadIdx).filter((r) => r.kind === 'classification') : [];
    const latestCls = readCls[0] ?? null;
    const doneCls = readCls.find((r) => r.status === 'done') ?? null;
    // Veredicto y camino del clasificador de la MISMA fila (H13 r1): la última
    // terminada; mientras un análisis nuevo corre se sigue mostrando la anterior.
    const running = latestCls?.status === 'pending' || latestCls?.status === 'running';
    const shownCls = running ? doneCls : latestCls;

    const view = EMPTY_VIEW(true, this.statusOf(latestRead));
    view.analysis_status = this.analysisStatusOf(doneRead, latestRead, latestCls);
    // Solo pagos por validar (H8 r1): reanalizar uno validado o cobrado gasta saldo sin servir.
    view.can_reanalyze = await this.matching.isPendingValidation(ref);
    if (!latestRead) {
      // Sin fila y sin nadie que la vaya a crear: el barrido solo toma pagos por validar con comprobante reciente.
      const since = receipt.uploaded_at ?? (await this.matching.loadMatchablePayment(ref)).registered_at;
      const tooOld = Date.now() - since.getTime() > PAYMENT_AI_LIMITS.auto_receipt_max_age_days * 24 * 3600_000;
      if (!view.can_reanalyze || tooOld) {
        view.status = 'unread';
        view.unread_reason = UNREAD_REASONS[view.can_reanalyze ? 'too_old' : 'already_resolved'];
      }
    } else if (view.status === 'unread') {
      const cut = latestRead.status === 'pending' || latestRead.status === 'running';
      view.unread_reason = UNREAD_REASONS[cut ? 'interrupted' : (latestRead.error_code ?? '')] ?? UNREAD_REASON_DEFAULT;
    }
    view.retrying =
      (view.status === 'pending' && this.isRetry(latestRead)) ||
      (view.analysis_status === 'pending' && this.isRetry(latestCls));

    let reading: ReceiptReading | null = null;
    let reuse: ReuseSummary = EMPTY_REUSE;
    if (doneRead) {
      const stored = this.orchestrator.readStored(doneRead);
      reading = stored.reading;
      reuse = stored.reuse;
      view.receipt = reading;
      view.reuse = { reused: reuse.reused, matches: reuse.matches };
      view.engine.vision = doneRead.engine_path === 'primary' || doneRead.engine_path === 'fallback' ? doneRead.engine_path : null;
    } else if (latestRead) {
      // Sin lectura igual se avisa si el mismo archivo ya se usó en otro pago (H5 r1).
      reuse = this.orchestrator.readStored(latestRead).reuse;
      view.reuse = { reused: reuse.reused, matches: reuse.matches };
    }
    if (shownCls) {
      const path = shownCls.engine_path;
      view.engine.classifier = path === 'primary' || path === 'fallback' || path === 'rules_only' ? path : null;
    }
    const clsResult = (shownCls?.result ?? null) as {
      comparison?: AiComparisonRow[];
      notice_id?: number | null;
      reuse?: ReuseSummary;
      scheduled?: boolean;
      edit_signals?: number;
    } | null;
    // El motivo se arma al leer con los datos guardados: un análisis anterior a
    // T154 también se explica con las reglas y palabras de hoy.
    let explanation = shownCls?.explanation ?? null;
    if (clsResult?.comparison?.length) {
      view.comparison = annotateRows(clsResult.comparison);
      explanation = rulesExplanation({
        verdict: (shownCls?.verdict as AiVerdict | null) ?? null,
        rows: view.comparison,
        reuse: clsResult.reuse ?? null,
        scheduled: !!clsResult.scheduled,
        edit_signals: clsResult.edit_signals ?? 0,
      });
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
      // H2 r2: sin aviso del banco, «consistente» solo lo es con el pago registrado.
      const withoutNotice = value === 'CONSISTENT' && clsResult?.notice_id == null;
      view.verdict = {
        value,
        label: withoutNotice ? CONSISTENT_WITHOUT_NOTICE_LABEL : AI_VERDICT_LABELS[value],
        // H3 r3: null cuando las reglas cambiaron el veredicto del modelo (la UI oculta el porcentaje).
        confidence: shownCls.confidence == null ? null : Number(shownCls.confidence),
        explanation: explanation ?? '',
      };
    }
    if (view.analysis_status === 'failed' && shownCls?.engine_path === 'rules_only') {
      view.rules_explanation = explanation;
    }
    const times = [doneRead?.completed_at, shownCls?.completed_at].filter((d): d is Date => !!d).map((d) => d.getTime());
    view.analyzed_at = times.length ? new Date(Math.max(...times)).toISOString() : null;
    return view;
  }

  /**
   * ¿Alguien la va a terminar? (T153: nada queda «Pendiente» para siempre.)
   * - Corriendo o pedida: mientras no se dé por cortada. El barrido retoma las
   *   automáticas pasado `stale_claim_ms` (por eso el doble); las manuales no.
   * - Fallida con intentos por gastar: solo mientras el reintento pueda llegar.
   */
  private inFlight(row: Row): boolean {
    if (row.status === 'pending' || row.status === 'running') {
      const limit = PAYMENT_AI_LIMITS.stale_claim_ms * (row.manual ? 1 : 2);
      return Date.now() - row.updated_at.getTime() < limit;
    }
    if (row.status !== 'failed' || row.attempts >= PAYMENT_AI_LIMITS.job_attempts) return false;
    // Falló en el último intento del trabajo: no viene otro aunque a la fila le sobren.
    if ((row.result as { no_retry?: boolean } | null)?.no_retry) return false;
    const failedAt = row.completed_at ?? row.updated_at;
    return Date.now() - failedAt.getTime() < PAYMENT_AI_LIMITS.retry_grace_ms;
  }

  /** Ya falló al menos una vez y espera (o corre) otro intento. */
  private isRetry(row: Row | null): boolean {
    return !!row && (row.status === 'failed' || row.attempts > 1);
  }

  /**
   * Estado del análisis de la lectura mostrada (H1 r2). Tras una lectura nueva
   * el análisis llega segundos después: mientras la lectura es la última y es
   * reciente, se espera (`pending`). Una lectura vieja sin análisis no espera nada.
   */
  private analysisStatusOf(doneRead: Row | null, latestRead: Row | null, cls: Row | null): PaymentAiAnalysisStatus | null {
    if (!doneRead) return null;
    if (cls) {
      if (this.inFlight(cls)) return 'pending';
      if (cls.status === 'done') return 'done';
      if (cls.status === 'no_balance') return 'no_balance';
      // Fallido sin reintento por venir, o cortado a mitad: el asistente sigue solo con reglas.
      return cls.status === 'skipped' ? null : 'failed';
    }
    const recent = !!doneRead.completed_at && Date.now() - doneRead.completed_at.getTime() < PAYMENT_AI_LIMITS.stale_claim_ms;
    return latestRead === doneRead && recent ? 'pending' : null;
  }

  private statusOf(read: Row | null): PaymentAiUiStatus {
    if (!read) return 'pending';
    switch (read.status) {
      case 'done':
        return 'read';
      case 'no_balance':
        return 'no_balance';
      case 'skipped':
        return 'unread';
      default:
        return this.inFlight(read) ? 'pending' : 'unread';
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

    // H5 r4: un solo pedido manual a la vez por pago. Con uno en curso (otra
    // pestaña, doble envío) se responde `pending` sin crear, encolar ni cobrar.
    const lastManual = await this.prisma.payment_ai_analyses.findFirst({
      where: { source_type: parsed.source_type, source_id: parsed.source_id, kind: 'receipt_read', manual: true },
      orderBy: { id: 'desc' },
      select: { id: true, status: true, updated_at: true },
    });
    if (
      lastManual &&
      (lastManual.status === 'pending' || lastManual.status === 'running') &&
      Date.now() - lastManual.updated_at.getTime() < PAYMENT_AI_LIMITS.stale_claim_ms
    ) {
      return { status: 'pending' };
    }

    const decision = await this.pool.check(storeId);
    if (!decision.allowed) return { status: 'no_balance' };

    // La llave sale de la última lectura manual: dos pedidos simultáneos que la
    // vieron igual chocan en la llave única y solo uno encola (y cobra).
    const nonce = `m${lastManual?.id ?? 0}`;
    const requestedBy = RequestContextService.getUserId() ?? null;
    // H1 r2: la lectura pedida queda escrita YA (`pending`, 0 intentos), así la
    // vista dice «Pendiente» desde el primer sondeo y no la lectura anterior.
    // El trabajo la toma con la misma llave (`claim`), sin crear otra.
    let requested: { id: number };
    try {
      requested = await this.prisma.payment_ai_analyses.create({
        data: {
          store_id: storeId,
          kind: 'receipt_read',
          dedup_key: manualReadKey(parsed.source_type, parsed.source_id, nonce),
          source_type: parsed.source_type,
          source_id: parsed.source_id,
          status: 'pending',
          attempts: 0,
          manual: true,
          requested_by_user_id: requestedBy,
        },
        select: { id: true },
      });
    } catch (e) {
      if ((e as { code?: string } | null)?.code === 'P2002') return { status: 'pending' };
      throw e;
    }
    try {
      await this.queue.enqueue(
        {
          kind: 'payment',
          store_id: storeId,
          organization_id: RequestContextService.getOrganizationId() ?? null,
          ref,
          manual: true,
          nonce,
          requested_by: requestedBy,
        },
        jobIdFor(storeId, `pay:${parsed.source_type}:${parsed.source_id}:manual:${nonce}`),
      );
    } catch (e) {
      // Sin trabajo, la fila pedida no puede quedar «Pendiente» para siempre. No se cobró nada.
      await this.prisma.payment_ai_analyses.update({
        where: { id: requested.id },
        data: { status: 'failed', attempts: PAYMENT_AI_LIMITS.job_attempts, error_code: 'enqueue_failed', completed_at: new Date() },
      });
      throw e;
    }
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
    })) as Array<{ kind: string; _count: { _all: number }; _sum: { tokens: number | null } }>;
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
