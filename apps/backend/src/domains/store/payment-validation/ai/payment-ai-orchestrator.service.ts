import { Inject, Injectable, Logger } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { simpleParser } from 'mailparser';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { AuditService } from '../../../../common/audit/audit.service';
import { S3Service } from '../../../../common/services/s3.service';
import { ErrorCodes } from '../../../../common/errors/error-codes';
import { DEFAULT_STORE_TIMEZONE, resolveStoreTimezone } from '../../../../common/utils/store-timezone.util';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import { AiPoolService } from '../../subscriptions/services/ai-pool.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { htmlToText } from '../inbound/bancolombia-notice.parser';
import { PaymentMatchingService, LoadedPayment, lastDigits } from '../services/payment-matching.service';
import { PaymentNoticeRawService } from '../services/payment-notice-raw.service';
import {
  AiCallTrace,
  AiVerdict,
  ClassificationInput,
  NoticeExtractorPort,
  PAYMENT_AI_LIMITS,
  PAYMENT_CLASSIFIER,
  PAYMENT_NOTICE_EXTRACTOR,
  PAYMENT_RECEIPT_VISION,
  PaymentAiOutcome,
  PaymentClassifierPort,
  PaymentSourceType,
  ReceiptReading,
  ReceiptVisionPort,
  parseValidatableRef,
} from '../payment-validation.types';
import {
  EMPTY_REUSE,
  ReuseReason,
  ReuseSummary,
  boundVerdict,
  buildReuseSummary,
  classificationKey,
  compareReceipt,
  ledgerDedupId,
  mimetypeFromKey,
  noticeParseKey,
  parseLocalDateTime,
  readKey,
  rulesExplanation,
} from './payment-ai-signals';
import { PaymentReceiptReuseService } from './payment-receipt-reuse.service';
import { PaymentReceiptSourceService } from './payment-receipt-source.service';

/** Fila de `payment_ai_analyses` (solo lo que se lee aquí). */
export interface AnalysisRow {
  id: number;
  kind: string;
  dedup_key: string;
  status: string;
  attempts: number;
  engine_path: string | null;
  app_key: string | null;
  model: string | null;
  tokens: number;
  cost_usd: unknown;
  result: unknown;
  verdict: string | null;
  confidence: unknown;
  explanation: string | null;
  error_code: string | null;
  notice_id: number | null;
  receipt_sha256: string | null;
  notified_at: Date | null;
  updated_at: Date;
  created_at: Date;
  completed_at: Date | null;
}

export interface AnalyzeOptions {
  /** «Volver a analizar»: llaves nuevas, vuelve a cobrar a propósito. */
  manual?: boolean;
  /** Mismo nonce en los reintentos del trabajo: la llave sigue siendo estable. */
  nonce?: string;
  requested_by?: number | null;
  /** Último intento del trabajo: si un paso falla aquí, nadie lo va a reintentar. */
  last_attempt?: boolean;
}

export interface AnalyzeResult {
  /** `disabled`, `no_receipt` y `skipped` no escriben nada. */
  status: 'disabled' | 'no_receipt' | 'skipped' | 'done' | 'no_balance' | 'unread' | 'pending';
  classification: 'done' | 'failed' | 'no_balance' | 'skipped' | 'capped' | 'pending' | null;
  /** Un paso falló con intentos por gastar: el trabajo debe reintentarse. */
  retryable: boolean;
}

export interface NoticeParseResult {
  status: 'disabled' | 'skipped' | 'done' | 'no_balance' | 'failed' | 'pending';
  retryable: boolean;
}

/** Un `pending`/`running` más viejo que esto se considera abandonado y se retoma. */
const STALE_CLAIM_MS = PAYMENT_AI_LIMITS.stale_claim_ms;
const NOTICE_TEXT_MAX_CHARS = 8000;

type ClaimInput = {
  kind: 'receipt_read' | 'classification' | 'notice_parse';
  dedup_key: string;
  source_type?: PaymentSourceType;
  source_id?: number;
  notice_id?: number | null;
  receipt_sha256?: string | null;
  manual?: boolean;
  requested_by?: number | null;
};

const isUniqueViolation = (e: unknown): boolean => (e as { code?: string } | null)?.code === 'P2002';

/**
 * Por qué no respondió el camino primario cuando atendió el respaldo (H5 r2):
 * `decisions_not_configured`, `timeout`… Queda en `error_code` y en la auditoría.
 */
function fallbackReason(calls: AiCallTrace[], path: 'primary' | 'fallback'): string | null {
  if (path !== 'fallback') return null;
  return calls.find((c) => c.engine_path === 'primary' && !c.ok)?.error_code ?? null;
}

/**
 * Lectura y análisis comparten los intentos del trabajo, pero cada fila cuenta
 * los suyos: un fallo en el último intento queda marcado para que la pantalla
 * no diga «Reintentando» cuando ya no hay un reintento por llegar (T154.6).
 */
function noRetryMark(opts: AnalyzeOptions): { no_retry?: true } {
  return opts.last_attempt ? { no_retry: true } : {};
}

/** Suma tokens y costo de las llamadas y elige la que atendió (la última ok, o la última). */
function summarizeCalls(calls: AiCallTrace[]) {
  const served = [...calls].reverse().find((c) => c.ok) ?? calls[calls.length - 1] ?? null;
  const tokens = calls.reduce((sum, c) => sum + (Number.isFinite(c.tokens) ? c.tokens : 0), 0);
  const costs = calls.map((c) => c.cost_usd).filter((c): c is number => typeof c === 'number');
  return {
    tokens,
    cost_usd: costs.length ? costs.reduce((a, b) => a + b, 0) : null,
    app_key: served?.app_key ?? null,
    model: served?.model ?? null,
  };
}

/**
 * QUI-1197 F4 — orquestador de la IA del asistente de validación (H1-H12).
 *
 * Regla de oro (S5): la IA solo aporta señales y una explicación. Nada aquí
 * valida, rechaza ni enlaza un pago. Con el interruptor apagado
 * (`enabled && ai_enabled` falso) NO hace nada: ni escrituras ni llamadas.
 *
 * Idempotencia (H5): cada paso reclama su fila en `payment_ai_analyses`
 * (`store_id + dedup_key` única) ANTES de llamar a la IA. Una fila `done` o
 * `skipped` no se vuelve a ejecutar; una `failed` solo mientras le queden
 * intentos; una `no_balance` cuando vuelve el saldo (H1 r3). La llave de
 * cobro al ai-pool es estable, así que ni un
 * reintento ni una llamada de reparación cobran dos veces.
 *
 * Nunca registra el contenido del comprobante ni del aviso: solo ids y llaves.
 */
@Injectable()
export class PaymentAiOrchestratorService {
  private readonly logger = new Logger(PaymentAiOrchestratorService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly matching: PaymentMatchingService,
    private readonly receipts: PaymentReceiptSourceService,
    private readonly reuse: PaymentReceiptReuseService,
    private readonly s3: S3Service,
    private readonly pool: AiPoolService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
    private readonly rawNotices: PaymentNoticeRawService,
    @Inject(PAYMENT_RECEIPT_VISION) private readonly vision: ReceiptVisionPort,
    @Inject(PAYMENT_CLASSIFIER) private readonly classifier: PaymentClassifierPort,
    @Inject(PAYMENT_NOTICE_EXTRACTOR) private readonly extractor: NoticeExtractorPort,
  ) {}

  private storeId(): number {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return storeId;
  }

  static newNonce(): string {
    return randomBytes(4).toString('hex');
  }

  // ======================================================== pago: lectura + análisis

  async analyzePayment(ref: string, opts: AnalyzeOptions = {}): Promise<AnalyzeResult> {
    const settings = await this.matching.getSettings();
    if (!settings.enabled || !settings.ai_enabled) {
      return { status: 'disabled', classification: null, retryable: false };
    }
    const storeId = this.storeId();
    const parsed = parseValidatableRef(ref);
    // H7 r3: un trabajo automático (o su reintento) de un pago que ya se validó,
    // rechazó o cobró entre el barrido y el trabajo no lee ni cobra nada.
    if (!opts.manual && !(await this.matching.isPendingValidation(ref))) {
      return { status: 'skipped', classification: null, retryable: false };
    }
    const receipt = await this.receipts.load(parsed);
    if (!receipt.key) return { status: 'no_receipt', classification: null, retryable: false };

    // Hash en streaming: sin IA ni costo. Cambiar el archivo es una lectura nueva (H8).
    const { sha256, size } = await this.s3.hashObject(receipt.key);
    const payment = await this.matching.loadMatchablePayment(ref);
    const nonce = opts.manual ? (opts.nonce ?? PaymentAiOrchestratorService.newNonce()) : null;
    const ctx: PaymentCtx = { storeId, ref, parsed, receiptKey: receipt.key, sha256, size, payment, nonce, opts };

    const read = await this.ensureRead(ctx);
    await this.bindToReceipt(read.row, receipt.key, receipt.uploaded_at);
    const retryRead = read.row.status === 'failed' && read.row.attempts < PAYMENT_AI_LIMITS.job_attempts;
    if (read.row.status === 'pending' || read.row.status === 'running') {
      // H4 r2: otra ejecución la tiene. Se reintenta con backoff: si este trabajo
      // terminara sin lanzar, BullMQ guardaría su jobId 1 h y el barrido no
      // podría volver a encolar el análisis que falta.
      return { status: 'pending', classification: null, retryable: true };
    }
    if (read.row.status === 'no_balance') return { status: 'no_balance', classification: null, retryable: false };
    if (read.row.status !== 'done' || !read.reading) {
      return { status: 'unread', classification: null, retryable: retryRead };
    }

    const cls = await this.ensureClassification(ctx, read.reading, read.reuse);
    return { status: 'done', classification: cls.state, retryable: cls.retryable };
  }

  /**
   * El cliente volvió a subir el MISMO archivo: la lectura se reutiliza con su
   * fecha anterior (H8), así que se anota a qué subida corresponde. Sin esto la
   * validación automática la trataría como la de un comprobante viejo (QUI-1449).
   */
  private async bindToReceipt(row: AnalysisRow, key: string, uploadedAt: Date | null): Promise<void> {
    if (!uploadedAt || row.created_at >= uploadedAt || row.status === 'pending' || row.status === 'running') return;
    const result = row.result && typeof row.result === 'object' ? (row.result as Record<string, unknown>) : {};
    if (result.receipt_key === key) return;
    await this.prisma.payment_ai_analyses.update({ where: { id: row.id }, data: { result: { ...result, receipt_key: key } } });
  }

  /** Lectura del comprobante (H1): reclama, comprueba saldo, lee, guarda huella y cobra una vez. */
  private async ensureRead(ctx: PaymentCtx): Promise<{ row: AnalysisRow; reading: ReceiptReading | null; reuse: ReuseSummary }> {
    const key = readKey(ctx.parsed.source_type, ctx.parsed.source_id, ctx.sha256, ctx.nonce);
    const claim = await this.claim(ctx.storeId, {
      kind: 'receipt_read',
      dedup_key: key,
      source_type: ctx.parsed.source_type,
      source_id: ctx.parsed.source_id,
      receipt_sha256: ctx.sha256,
      manual: !!ctx.opts.manual,
      requested_by: ctx.opts.requested_by ?? null,
    });
    if (!claim.mine) {
      const stored = this.readStored(claim.row);
      return { row: claim.row, reading: stored.reading, reuse: stored.reuse };
    }

    // H5 r1: el mismo archivo en otro pago es una regla, no IA. Se registra y se
    // busca ANTES de leer, así la alerta no depende de que la visión funcione.
    const source = { type: ctx.parsed.source_type, id: ctx.parsed.source_id };
    await this.reuse.recordImage(source, ctx.sha256);
    const imageReuse = await this.reuse.find(source, ctx.sha256, null, ctx.receiptKey);
    const unreadEnd = async (patch: Record<string, unknown>) => {
      const row = await this.finish(claim.row, { ...patch, result: { reuse: imageReuse } });
      await this.propagateReuse(ctx, imageReuse);
      await this.auditStep(ctx.storeId, row, ctx.opts);
      if (imageReuse.reused) await this.notifyOnce(ctx, row.id, 'ya se usó en otro pago');
      return { row, reading: null, reuse: imageReuse };
    };

    const decision = await this.pool.check(ctx.storeId);
    if (!decision.allowed) return unreadEnd({ status: 'no_balance', error_code: 'AI_POOL_001' });
    if (ctx.size > PAYMENT_AI_LIMITS.max_receipt_bytes) {
      return unreadEnd({ status: 'skipped', error_code: 'receipt_too_large' });
    }

    let outcome: PaymentAiOutcome<ReceiptReading>;
    try {
      const buffer = await this.s3.downloadFile(ctx.receiptKey);
      outcome = await this.vision.read({
        store_id: ctx.storeId,
        file: {
          buffer,
          mimetype: mimetypeFromKey(ctx.receiptKey),
          size: buffer.length,
          originalname: ctx.receiptKey.split('/').pop() ?? 'comprobante',
        },
        dedup_id: `payval:${ctx.storeId}:${key}`,
      });
    } catch (e) {
      // Solo el código del fallo: nunca el contenido ni el mensaje del proveedor.
      this.logger.warn(`PAYVAL_AI read failed key=${key} code=${(e as { code?: string })?.code ?? 'unexpected'}`);
      outcome = { ok: false, reason: 'failed', error_code: 'unexpected', calls: [] };
    }

    const trace = summarizeCalls(outcome.calls);
    let row: AnalysisRow;
    let reading: ReceiptReading | null = null;
    let reuse = imageReuse;
    if (outcome.ok) {
      reading = outcome.data;
      reuse = await this.reuse.find(source, ctx.sha256, reading, ctx.receiptKey);
      await this.reuse.record(source, ctx.sha256, reading);
      row = await this.finish(claim.row, {
        status: 'done',
        engine_path: outcome.path,
        result: { ...reading, reuse },
        error_code: fallbackReason(outcome.calls, outcome.path),
        ...trace,
      });
    } else {
      row = await this.finish(claim.row, {
        status: outcome.reason === 'no_balance' ? 'no_balance' : 'failed',
        error_code: outcome.error_code ?? null,
        result: { reuse: imageReuse, ...noRetryMark(ctx.opts) },
        ...trace,
      });
    }
    await this.ledger(ctx.storeId, 'receipt_read', key, trace.tokens, ctx.parsed, outcome.calls.some((c) => c.ok));
    await this.propagateReuse(ctx, reuse);
    await this.auditStep(ctx.storeId, row, ctx.opts);

    const reasons: string[] = [];
    if (reuse.reused) reasons.push('ya se usó en otro pago');
    if (reading?.scheduled) reasons.push('es de una transferencia programada');
    if (reasons.length) await this.notifyOnce(ctx, row.id, reasons.join(' y '));
    return { row, reading, reuse };
  }

  /** Análisis del veredicto (H2): aviso candidato + comparación por reglas + modelo de decisión. */
  private async ensureClassification(
    ctx: PaymentCtx,
    reading: ReceiptReading,
    reuse: ReuseSummary,
  ): Promise<{ state: NonNullable<AnalyzeResult['classification']>; retryable: boolean }> {
    const { candidates } = await this.matching.candidatesForPayment(ctx.ref);
    const best = candidates[0] ?? null;
    const notice = best
      ? ((await this.prisma.bank_payment_notices.findFirst({
          where: { id: best.notice_id, store_id: ctx.storeId },
          select: {
            id: true,
            status: true,
            parse_status: true,
            bank: true,
            amount: true,
            occurred_at: true,
            payer_name: true,
            reference: true,
            destination_account_last4: true,
          },
        })) as NoticeData | null)
      : null;
    const key = classificationKey(ctx.parsed.source_type, ctx.parsed.source_id, ctx.sha256, notice?.id ?? null, ctx.nonce);

    // Tope de análisis automáticos por comprobante de ESTE pago (H7). El manual no cuenta.
    if (!ctx.opts.manual) {
      const existing = await this.prisma.payment_ai_analyses.findFirst({
        where: { store_id: ctx.storeId, dedup_key: key },
        select: { id: true },
      });
      if (!existing) {
        const used = await this.prisma.payment_ai_analyses.count({
          where: {
            store_id: ctx.storeId,
            kind: 'classification',
            receipt_sha256: ctx.sha256,
            // H7 r1: por pago. Con un comprobante reutilizado, los análisis del otro pago no cuentan.
            source_type: ctx.parsed.source_type,
            source_id: ctx.parsed.source_id,
            manual: false,
          },
        });
        if (used >= PAYMENT_AI_LIMITS.max_auto_analyses_per_receipt) return { state: 'capped', retryable: false };
      }
    }

    const claim = await this.claim(ctx.storeId, {
      kind: 'classification',
      dedup_key: key,
      source_type: ctx.parsed.source_type,
      source_id: ctx.parsed.source_id,
      notice_id: notice?.id ?? null,
      receipt_sha256: ctx.sha256,
      manual: !!ctx.opts.manual,
      requested_by: ctx.opts.requested_by ?? null,
    });
    if (!claim.mine) return this.classificationState(claim.row);

    const decision = await this.pool.check(ctx.storeId);
    if (!decision.allowed) {
      const row = await this.finish(claim.row, { status: 'no_balance', error_code: 'AI_POOL_001' });
      await this.auditStep(ctx.storeId, row, ctx.opts);
      return { state: 'no_balance', retryable: false };
    }

    const account = ctx.payment.bank_account_id
      ? ((await this.prisma.bank_accounts.findFirst({
          where: { id: ctx.payment.bank_account_id },
          select: { account_number: true, bank_name: true, bank_code: true },
        })) as { account_number: string | null; bank_name: string | null; bank_code?: string | null } | null)
      : null;
    const paymentAccountLast4 = lastDigits(account?.account_number);
    const comparison = compareReceipt(
      reading,
      {
        amount: ctx.payment.amount,
        registered_at: ctx.payment.registered_at,
        customer_name: ctx.payment.customer_name,
        receipt_reference: ctx.payment.receipt_reference ?? null,
        destination_account_last4: paymentAccountLast4,
        bank: account?.bank_name ?? null,
        bank_code: account?.bank_code ?? null,
      },
      notice
        ? {
            amount: notice.amount == null ? null : Number(notice.amount),
            occurred_at: notice.occurred_at ?? null,
            payer_name: notice.payer_name ?? null,
            reference: notice.reference ?? null,
            destination_account_last4: notice.destination_account_last4 ?? null,
            bank: notice.bank ?? null,
          }
        : null,
      await this.storeTimezone(ctx.storeId),
    );
    const input: ClassificationInput = {
      payment: {
        amount: ctx.payment.amount,
        // Supuesto: los pagos por transferencia de Pagos son en COP (la moneda no viaja en LoadedPayment).
        currency: 'COP',
        registered_at: ctx.payment.registered_at.toISOString(),
        customer_name: ctx.payment.customer_name,
        destination_account_last4: paymentAccountLast4,
      },
      receipt: reading,
      notice: notice
        ? {
            bank: notice.bank ?? null,
            amount: notice.amount == null ? null : Number(notice.amount),
            occurred_at: notice.occurred_at ? notice.occurred_at.toISOString() : null,
            payer_name: notice.payer_name ?? null,
            reference: notice.reference ?? null,
            destination_account_last4: notice.destination_account_last4 ?? null,
            // H6 r2: un aviso leído con IA no es confiable aunque esté sin asignar.
            trusted: notice.status === 'unassigned' && notice.parse_status === 'template',
            ai_read: notice.parse_status === 'ai',
          }
        : null,
      reuse: { reused: reuse.reused, reasons: reuse.reasons, other_payments: reuse.matches.length },
      rule_comparison: comparison.rows,
    };

    let outcome: PaymentAiOutcome<{ verdict: AiVerdict; confidence: number; reason: string | null }>;
    try {
      outcome = await this.classifier.classify({
        store_id: ctx.storeId,
        data: input,
        dedup_id: `payval:${ctx.storeId}:${key}`,
      });
    } catch (e) {
      this.logger.warn(`PAYVAL_AI classify failed key=${key} code=${(e as { code?: string })?.code ?? 'unexpected'}`);
      outcome = { ok: false, reason: 'failed', error_code: 'unexpected', calls: [] };
    }

    const trace = summarizeCalls(outcome.calls);
    const extras = { scheduled: reading.scheduled, edit_signals: reading.edit_signals?.length ?? 0 };
    const baseResult = { comparison: comparison.rows, reuse, notice_id: notice?.id ?? null, ...extras };
    let row: AnalysisRow;
    if (outcome.ok) {
      // H3 r1: la explicación que lee quien valida sale SIEMPRE de las reglas. El
      // motivo libre del modelo (que un comprobante podría dirigir) solo queda
      // guardado para auditoría, nunca se muestra.
      const modelReason = outcome.data.reason?.trim().slice(0, 200) || null;
      // H2 r2: el veredicto que se guarda (y puntúa y se muestra) lo acotan las
      // reglas; el crudo del modelo queda solo para auditoría.
      const verdict = boundVerdict(outcome.data.verdict, {
        rows: comparison.rows,
        reuse,
        scheduled: extras.scheduled,
        edit_signals: extras.edit_signals,
      });
      const explanation = rulesExplanation({
        verdict,
        rows: comparison.rows,
        reuse,
        scheduled: extras.scheduled,
        edit_signals: extras.edit_signals,
      });
      row = await this.finish(claim.row, {
        status: 'done',
        engine_path: outcome.path,
        verdict,
        // H3 r3: la confianza es la del veredicto del MODELO. Si las reglas lo
        // cambiaron, esa cifra no describe el veredicto mostrado: no se guarda.
        confidence: verdict === outcome.data.verdict ? outcome.data.confidence : null,
        explanation,
        result: {
          ...baseResult,
          model_verdict: outcome.data.verdict,
          model_confidence: outcome.data.confidence,
          model_reason: modelReason,
          bounded_by_rules: verdict !== outcome.data.verdict,
        },
        error_code: fallbackReason(outcome.calls, outcome.path),
        ...trace,
      });
    } else if (outcome.reason === 'no_balance') {
      row = await this.finish(claim.row, { status: 'no_balance', error_code: outcome.error_code ?? 'AI_POOL_001', ...trace });
    } else {
      // Ambos modelos fallaron: el asistente sigue solo con reglas y queda registrado (S3).
      row = await this.finish(claim.row, {
        status: 'failed',
        engine_path: 'rules_only',
        verdict: null,
        explanation: rulesExplanation({ verdict: null, rows: comparison.rows, reuse, scheduled: extras.scheduled, edit_signals: extras.edit_signals }),
        result: { ...baseResult, ...noRetryMark(ctx.opts) },
        error_code: outcome.error_code ?? null,
        ...trace,
      });
    }
    await this.ledger(ctx.storeId, 'classification', key, trace.tokens, ctx.parsed, outcome.calls.some((c) => c.ok));
    await this.auditStep(ctx.storeId, row, ctx.opts);

    if (outcome.ok && row.verdict === 'FRAUD_SUSPECTED') {
      // Una sola alerta por pago: si la lectura ya avisó (reutilizado/programado), no se repite.
      const readRow = await this.prisma.payment_ai_analyses.findFirst({
        where: { store_id: ctx.storeId, kind: 'receipt_read', receipt_sha256: ctx.sha256, source_type: ctx.parsed.source_type, source_id: ctx.parsed.source_id },
        orderBy: { id: 'desc' },
        select: { notified_at: true },
      });
      if (readRow?.notified_at) {
        await this.prisma.payment_ai_analyses.updateMany({ where: { id: row.id, notified_at: null }, data: { notified_at: new Date() } });
      } else {
        await this.notifyOnce(ctx, row.id, 'tiene señales de fraude');
      }
    }
    return this.classificationState(row);
  }

  private classificationState(row: AnalysisRow): { state: NonNullable<AnalyzeResult['classification']>; retryable: boolean } {
    switch (row.status) {
      case 'done':
        return { state: 'done', retryable: false };
      case 'no_balance':
        return { state: 'no_balance', retryable: false };
      case 'failed':
        return { state: 'failed', retryable: row.attempts < PAYMENT_AI_LIMITS.job_attempts };
      case 'skipped':
        return { state: 'skipped', retryable: false };
      default:
        // Reclamado por otra ejecución (H4 r2): reintentar, no darlo por terminado.
        return { state: 'pending', retryable: true };
    }
  }

  // ======================================================== aviso desconocido (H10)

  async parseNotice(noticeId: number, opts: { requested_by?: number | null } = {}): Promise<NoticeParseResult> {
    const settings = await this.matching.getSettings();
    if (!settings.enabled || !settings.ai_enabled) return { status: 'disabled', retryable: false };
    const storeId = this.storeId();
    const notice = (await this.prisma.bank_payment_notices.findFirst({
      where: { id: noticeId, store_id: storeId },
      select: { id: true, parse_status: true },
    })) as { id: number; parse_status: string } | null;
    if (!notice || notice.parse_status !== 'unrecognized') return { status: 'skipped', retryable: false };

    const key = noticeParseKey(noticeId);
    const claim = await this.claim(storeId, {
      kind: 'notice_parse',
      dedup_key: key,
      notice_id: noticeId,
      requested_by: opts.requested_by ?? null,
    });
    if (!claim.mine) return this.noticeState(claim.row);

    const decision = await this.pool.check(storeId);
    if (!decision.allowed) {
      const row = await this.finish(claim.row, { status: 'no_balance', error_code: 'AI_POOL_001' });
      await this.auditStep(storeId, row, opts);
      return { status: 'no_balance', retryable: false };
    }

    // Texto plano del correo original mientras siga en el bucket. Nunca se guarda ni se registra.
    let text = '';
    try {
      const raw = await this.rawNotices.download(noticeId);
      const mail = await simpleParser(raw.contents, { skipImageLinks: true, skipTextToHtml: true, skipTextLinks: true });
      text = (mail.text || htmlToText(typeof mail.html === 'string' ? mail.html : '')).trim().slice(0, NOTICE_TEXT_MAX_CHARS);
    } catch (e) {
      const code = e instanceof VendixHttpException ? (e as VendixHttpException & { errorCode?: string }).errorCode : null;
      const unavailable = code === ErrorCodes.PAYVAL_NOTICE_RAW_UNAVAILABLE.code;
      const row = await this.finish(claim.row, {
        status: unavailable ? 'skipped' : 'failed',
        error_code: unavailable ? 'raw_unavailable' : 'raw_read_failed',
      });
      await this.auditStep(storeId, row, opts);
      return this.noticeState(row);
    }
    if (!text) {
      const row = await this.finish(claim.row, { status: 'skipped', error_code: 'empty_text' });
      await this.auditStep(storeId, row, opts);
      return { status: 'skipped', retryable: false };
    }

    let outcome: Awaited<ReturnType<NoticeExtractorPort['extract']>>;
    try {
      outcome = await this.extractor.extract({ store_id: storeId, text, dedup_id: `payval:${storeId}:${key}` });
    } catch (e) {
      this.logger.warn(`PAYVAL_AI notice extract failed key=${key} code=${(e as { code?: string })?.code ?? 'unexpected'}`);
      outcome = { ok: false, reason: 'failed', error_code: 'unexpected', calls: [] };
    }

    const trace = summarizeCalls(outcome.calls);
    let row: AnalysisRow;
    if (outcome.ok) {
      const data = outcome.data;
      const when = parseLocalDateTime(data.occurred_at, await this.storeTimezone(storeId));
      let applied = false;
      if (data.is_transfer_received && data.amount != null && data.amount > 0 && when) {
        // Solo cambia los datos leídos y `parse_status`: estado y confianza del aviso quedan intactos.
        const updated = await this.prisma.bank_payment_notices.updateMany({
          where: { id: noticeId, store_id: storeId, parse_status: 'unrecognized' },
          data: {
            amount: data.amount,
            occurred_at: when,
            payer_name: data.payer_name ? data.payer_name.slice(0, 200) : null,
            reference: data.reference ? data.reference.slice(0, 120) : null,
            destination_account_last4: data.destination_account_last4 ? data.destination_account_last4.slice(0, 8) : null,
            parse_status: 'ai',
          },
        });
        applied = updated.count > 0;
      }
      row = await this.finish(claim.row, {
        status: 'done',
        engine_path: outcome.path,
        result: { is_transfer_received: data.is_transfer_received, applied },
        error_code: null,
        ...trace,
      });
    } else {
      row = await this.finish(claim.row, {
        status: outcome.reason === 'no_balance' ? 'no_balance' : 'failed',
        error_code: outcome.error_code ?? null,
        ...trace,
      });
    }
    await this.ledger(storeId, 'notice_parse', key, trace.tokens, null, outcome.calls.some((c) => c.ok));
    await this.auditStep(storeId, row, opts);
    return this.noticeState(row);
  }

  private noticeState(row: AnalysisRow): NoticeParseResult {
    switch (row.status) {
      case 'done':
        return { status: 'done', retryable: false };
      case 'no_balance':
        return { status: 'no_balance', retryable: false };
      case 'failed':
        return { status: 'failed', retryable: row.attempts < PAYMENT_AI_LIMITS.job_attempts };
      case 'skipped':
        return { status: 'skipped', retryable: false };
      default:
        return { status: 'pending', retryable: false };
    }
  }

  // ======================================================== reclamo, cierre, cobro y rastro

  /**
   * Reclama la fila del paso (H5). Inserta o lee: solo quien la crea (o la
   * retoma por reintento, abandono o saldo recuperado) llama a la IA; una
   * `done` o `skipped` nunca se vuelve a ejecutar. Una `no_balance` se retoma
   * (H1 r3): el barrido solo la re-encola cuando la tienda vuelve a tener saldo.
   */
  private async claim(storeId: number, input: ClaimInput): Promise<{ row: AnalysisRow; mine: boolean }> {
    // Un reintento encuentra su fila: se busca antes de crear para no chocar con
    // la llave única en cada vuelta (T153). La única sigue cubriendo la carrera.
    const find = async () =>
      (await this.prisma.payment_ai_analyses.findFirst({
        where: { store_id: storeId, dedup_key: input.dedup_key },
      })) as AnalysisRow | null;
    let existing = await find();
    if (!existing) {
      try {
        const created = await this.prisma.payment_ai_analyses.create({
          data: {
            store_id: storeId,
            kind: input.kind,
            dedup_key: input.dedup_key,
            source_type: input.source_type ?? null,
            source_id: input.source_id ?? null,
            notice_id: input.notice_id ?? null,
            receipt_sha256: input.receipt_sha256 ?? null,
            status: 'running',
            attempts: 1,
            manual: !!input.manual,
            requested_by_user_id: input.requested_by ?? null,
          },
        });
        return { row: created as AnalysisRow, mine: true };
      } catch (e) {
        if (!isUniqueViolation(e)) throw e;
        existing = await find();
      }
    }
    if (!existing) throw new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_NOT_FOUND);

    const staleBefore = new Date(Date.now() - STALE_CLAIM_MS);
    let retake: Record<string, unknown> | null = null;
    if (existing.status === 'pending' && existing.attempts === 0) {
      // «Volver a analizar» deja la fila pedida al instante (H1 r2): la toma el trabajo.
      retake = { id: existing.id, status: 'pending', attempts: 0 };
    } else if (existing.status === 'no_balance') {
      // H1 r3: «sin saldo» no es terminal. Las ventanas del ai-pool se renuevan
      // solas; el trabajo que llega con saldo la retoma con la MISMA llave de
      // cobro. Sin sumar intento: sin saldo no hubo llamada ni cobro.
      retake = { id: existing.id, status: 'no_balance' };
    } else if (existing.status === 'failed' && existing.attempts < PAYMENT_AI_LIMITS.job_attempts) {
      retake = { id: existing.id, status: 'failed', attempts: { lt: PAYMENT_AI_LIMITS.job_attempts } };
    } else if ((existing.status === 'pending' || existing.status === 'running') && existing.updated_at < staleBefore) {
      retake = { id: existing.id, status: existing.status, updated_at: { lt: staleBefore } };
    }
    if (!retake) return { row: existing, mine: false };

    // Compare-and-set: dos trabajadores no retoman la misma fila.
    const won = await this.prisma.payment_ai_analyses.updateMany({
      where: { ...retake, store_id: storeId },
      data: {
        status: 'running',
        ...(existing.status === 'no_balance' ? {} : { attempts: { increment: 1 } }),
        error_code: null,
        ...(input.receipt_sha256 ? { receipt_sha256: input.receipt_sha256 } : {}),
      },
    });
    if (!won.count) return { row: existing, mine: false };
    const fresh = (await this.prisma.payment_ai_analyses.findFirst({
      where: { id: existing.id, store_id: storeId },
    })) as AnalysisRow;
    return { row: fresh, mine: true };
  }

  private async finish(row: AnalysisRow, patch: Record<string, unknown>): Promise<AnalysisRow> {
    const updated = await this.prisma.payment_ai_analyses.update({
      where: { id: row.id },
      data: { ...patch, completed_at: new Date() },
    });
    return updated as AnalysisRow;
  }

  /** Consumo del asistente (S7): una fila por llave, `ON CONFLICT DO NOTHING` por la única. */
  private async ledger(
    storeId: number,
    kind: 'receipt_read' | 'classification' | 'notice_parse',
    key: string,
    tokens: number,
    source: { source_type: PaymentSourceType; source_id: number } | null,
    answered = false,
  ): Promise<void> {
    // H8 r3: un paso que la IA respondió cuenta en el consumo aunque el
    // proveedor no reporte tokens (decisions sin `usage`): fila con 0 tokens.
    if (!answered && !(tokens > 0)) return;
    const dedup_id = ledgerDedupId(key);
    try {
      // Un reintento con la misma llave ya está contado: no se intenta duplicar.
      const counted = await this.prisma.payment_assistant_ai_usage.findFirst({
        where: { store_id: storeId, dedup_id },
        select: { id: true },
      });
      if (counted) return;
      await this.prisma.payment_assistant_ai_usage.create({
        data: {
          store_id: storeId,
          kind: kind === 'classification' ? 'analysis' : kind,
          tokens: tokens > 0 ? Math.floor(tokens) : 0,
          dedup_id,
          source_type: source?.source_type ?? null,
          source_id: source?.source_id ?? null,
        },
      });
    } catch (e) {
      if (!isUniqueViolation(e)) this.logger.warn(`PAYVAL_AI ledger failed key=${key}`);
    }
  }

  /** H12: metadatos del análisis, sin contenido del comprobante ni del aviso. */
  private async auditStep(storeId: number, row: AnalysisRow, opts: { manual?: boolean; requested_by?: number | null }): Promise<void> {
    try {
      await this.audit.log({
        userId: opts.requested_by ?? undefined,
        storeId,
        organizationId: RequestContextService.getOrganizationId(),
        action: 'payment_assistant.ai_analysis_completed',
        resource: 'payment_ai_analyses',
        resourceId: row.id,
        metadata: {
          kind: row.kind,
          dedup_key: row.dedup_key,
          status: row.status,
          engine_path: row.engine_path,
          error_code: row.error_code,
          app_key: row.app_key,
          model: row.model,
          tokens: row.tokens ?? 0,
          cost_usd: row.cost_usd == null ? null : Number(row.cost_usd),
          manual: !!opts.manual,
        },
      });
    } catch {
      this.logger.warn(`PAYVAL_AI audit failed row=${row.id}`);
    }
  }

  /** Zona de la tienda (H9 r1); si no se puede leer, Bogotá: la comparación degrada, no falla. */
  private async storeTimezone(storeId: number): Promise<string> {
    try {
      return await resolveStoreTimezone(this.prisma, storeId);
    } catch {
      return DEFAULT_STORE_TIMEZONE;
    }
  }

  /** «de la orden #1234 por $50.000» / «del anticipo #12 por $50.000» (H4 r1). */
  private async paymentLabel(ctx: PaymentCtx): Promise<string> {
    const amount = `$${Math.round(ctx.payment.amount).toLocaleString('es-CO')}`;
    if (ctx.parsed.source_type === 'order_payment') {
      const order = ctx.payment.order_id
        ? ((await this.prisma.orders.findFirst({
            where: { id: ctx.payment.order_id, store_id: ctx.storeId },
            select: { order_number: true },
          })) as { order_number: string | null } | null)
        : null;
      const number = order?.order_number ?? (ctx.payment.order_id ? String(ctx.payment.order_id) : null);
      return number ? `de la orden #${number} por ${amount}` : `del pago por ${amount}`;
    }
    return `del anticipo #${ctx.parsed.source_id} por ${amount}`;
  }

  /** H11: una sola notificación por fila de análisis (guarda `notified_at`). */
  private async notifyOnce(ctx: PaymentCtx, rowId: number, reason: string): Promise<void> {
    const claimed = await this.prisma.payment_ai_analyses.updateMany({
      where: { id: rowId, store_id: ctx.storeId, notified_at: null },
      data: { notified_at: new Date() },
    });
    if (!claimed.count) return;
    try {
      const label = await this.paymentLabel(ctx);
      // Flujo administrativo `payment_receipt_suspicious` (QUI-1196): el hub
      // aplica lo que la tienda configuró (campana, sonido, correo, destinatarios).
      await this.notifications.createAndBroadcast(
        ctx.storeId,
        'payment_receipt_suspicious',
        'Un comprobante parece falso',
        `El comprobante ${label} ${reason}. Revísalo antes de validar.`,
        { ref: ctx.ref, route: `/admin/payments/detail/${ctx.ref}` },
      );
    } catch {
      this.logger.warn(`PAYVAL_AI notification failed ref=${ctx.ref}`);
    }
  }

  /**
   * H3 r2: la reutilización se detecta al leer el pago que llega DESPUÉS. Para
   * que el pago anterior también muestre la alerta roja, su última lectura
   * terminada recibe la coincidencia inversa. Sin notificación nueva: el aviso
   * ya salió una vez, con el pago que reutilizó el comprobante. Si el otro pago
   * aún no tiene lectura, la suya encontrará esta huella al leerse.
   */
  private async propagateReuse(ctx: PaymentCtx, reuse: ReuseSummary): Promise<void> {
    if (!reuse.reused) return;
    const reasonsByRef = new Map<string, Set<ReuseReason>>();
    for (const match of reuse.matches) {
      const set = reasonsByRef.get(match.ref) ?? new Set();
      set.add(match.reason);
      reasonsByRef.set(match.ref, set);
    }
    for (const [otherRef, reasons] of reasonsByRef) {
      try {
        const other = parseValidatableRef(otherRef);
        const row = (await this.prisma.payment_ai_analyses.findFirst({
          where: {
            store_id: ctx.storeId,
            kind: 'receipt_read',
            source_type: other.source_type,
            source_id: other.source_id,
            status: { in: ['done', 'failed', 'no_balance', 'skipped'] },
          },
          orderBy: { id: 'desc' },
          select: { id: true, result: true },
        })) as Pick<AnalysisRow, 'id' | 'result'> | null;
        if (!row) continue;
        const result = row.result && typeof row.result === 'object' ? (row.result as Record<string, unknown>) : {};
        const current = (result.reuse as ReuseSummary | undefined) ?? EMPTY_REUSE;
        const merged = [...current.matches];
        for (const reason of reasons) {
          if (!merged.some((m) => m.ref === ctx.ref && m.reason === reason)) merged.push({ ref: ctx.ref, reason });
        }
        if (merged.length === current.matches.length) continue;
        await this.prisma.payment_ai_analyses.update({
          where: { id: row.id },
          data: { result: { ...result, reuse: buildReuseSummary(merged) } },
        });
      } catch {
        // Solo ids: nunca el contenido de la lectura.
        this.logger.warn(`PAYVAL_AI reuse propagation failed ref=${ctx.ref} other=${otherRef}`);
      }
    }
  }

  /** Lectura guardada de una fila `receipt_read` ya hecha. */
  readStored(row: Pick<AnalysisRow, 'status' | 'result'>): { reading: ReceiptReading | null; reuse: ReuseSummary } {
    if (!row.result || typeof row.result !== 'object') return { reading: null, reuse: EMPTY_REUSE };
    // `receipt_key` es interno: no forma parte de lo leído.
    const { reuse, receipt_key: _key, ...reading } = row.result as ReceiptReading & { reuse?: ReuseSummary; receipt_key?: string };
    // Sin lectura (falló, sin saldo, muy grande) igual queda la reutilización por archivo (H5 r1).
    if (row.status !== 'done') return { reading: null, reuse: reuse ?? EMPTY_REUSE };
    return { reading: reading as ReceiptReading, reuse: reuse ?? EMPTY_REUSE };
  }
}

interface PaymentCtx {
  storeId: number;
  ref: string;
  parsed: { source_type: PaymentSourceType; source_id: number };
  receiptKey: string;
  sha256: string;
  size: number;
  payment: LoadedPayment;
  nonce: string | null;
  opts: AnalyzeOptions;
}

interface NoticeData {
  id: number;
  status: string;
  parse_status: string;
  bank: string | null;
  amount: unknown;
  occurred_at: Date | null;
  payer_name: string | null;
  reference: string | null;
  destination_account_last4: string | null;
}
