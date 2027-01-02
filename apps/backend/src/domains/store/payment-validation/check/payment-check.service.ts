import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Prisma, payment_checks } from '@prisma/client';
import { AuditService } from '../../../../common/audit/audit.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ErrorCodes } from '../../../../common/errors/error-codes';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import { DEFAULT_STORE_TIMEZONE, localDateString, resolveStoreTimezone } from '../../../../common/utils/store-timezone.util';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { VexiAttachmentsService } from '../../vexi/vexi-attachments.service';
import { parseLocalDateTime } from '../ai/payment-ai-signals';
import { MIN_REFERENCE_LENGTH, PaymentReceiptReuseService } from '../ai/payment-receipt-reuse.service';
import { PaymentReceiptSourceService } from '../ai/payment-receipt-source.service';
import { ReadOnceDetail, ReceiptReadService, missingFields } from '../ai/receipt-read.service';
import { BlockedAttemptRecorder } from '../blocked/blocked-attempt.recorder';
import {
  CHECK_FOLLOW_UP_MINUTES,
  CHECK_LOOKBACK_MINUTES,
  CHECK_RECEIPT_WINDOW_MINUTES,
  PAYMENT_CHECK_PERMISSION,
  PaymentCheckAnswer,
  PaymentCheckChannel,
  PaymentCheckInput,
  PaymentCheckNoAnswer,
  PaymentCheckResult,
  PaymentCheckSaleOption,
} from '../contracts/payment-check.contract';
import { ReceiptHandoffReading } from '../contracts/receipt-handoff.contract';
import { type PaymentSourceType, ResolvedAssistantSettings, parseValidatableRef } from '../payment-validation.types';
import { LoadedPayment, PaymentMatchingService } from '../services/payment-matching.service';
import { normalizeReference } from '../services/payment-scoring';
import { PaymentReceiptUploadService } from '../services/payment-receipt-upload.service';
import { CLAIM_STALE_MS, PaymentValidationActionsService } from '../services/payment-validation-actions.service';
import { PaymentNoticeHoldsService } from '../sources/payment-notice-holds.service';
import { PaymentCheckFollowUpQueue } from './payment-check-follow-up.queue';
import {
  CheckAccount,
  CheckDecision,
  CheckNotice,
  bankLabel,
  decideCheck,
  heldReachesStore,
  isAuthentic,
  isFree,
  reachesStore,
  receiptAccounts,
} from './payment-check.rules';
import { describeCheck } from './payment-check.text';
import type { ChargeTicketRef } from '../contracts/payment-check.contract';

export const VALIDATE_PERMISSION = 'store:payments:validate';
const MINUTE = 60_000;
const MAX_AMOUNT = 1_000_000_000;
const MAX_SALE_OPTIONS = 5;
/** Lo máximo que dura aplicar un pago con su comprobante reservado. */
const APPLY_LOCK_MS = 60_000;
/** Otra consulta está leyendo la misma foto: se espera su resultado un momento. */
const READING_POLLS = 16;
const READING_POLL_MS = 500;
/** ISO con zona: sin ella la hora sería ambigua. */
const ZONED_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
/** Lo que pide una confirmación que solo se da en la pantalla del pago. */
const REVIEW_CODES = new Set([
  'PAYVAL_NOTICE_UNTRUSTED_ACK_REQUIRED',
  'PAYVAL_NOTICE_OUT_OF_WINDOW_ACK_REQUIRED',
  'PAYVAL_NOTICE_MISMATCH',
  'PAYVAL_NOTICE_NOT_USABLE',
  'PAYVAL_PARTIAL_PAYMENT',
  'PAYVAL_EXCEEDS_CREDIT_BALANCE',
]);

type Row = payment_checks;
interface Used {
  payment_ref: string;
  used_at: Date;
  used_by_user_id: number | null;
  /** Lo validó el asistente, no una persona. */
  automatic: boolean;
}
/** Un aviso que puede ser el preguntado y espera tienda. `trusted`: auténtico. */
interface Held {
  trusted: boolean;
}
interface Subject {
  id: number;
  channel: PaymentCheckChannel;
  amount: number;
  asked_at: Date | null;
  from: Date;
  to: Date;
  sha256: string | null;
  reading: ReceiptHandoffReading | null;
  payment_ref: string | null;
  /** Aviso ya confirmado en esta consulta: se vuelve a mirar ESE, no otro igual. */
  pinned: number | null;
  /** El que eligió la persona entre varios iguales: nunca se cambia por otro. */
  picked: number | null;
  /** El que ya se dijo, con certeza, que se usó en otra venta. */
  known_used: number | null;
  follow_up_until: Date | null;
}

/**
 * QUI-1462 — «¿entró este pago?». Mira los avisos del banco de la tienda y
 * responde; no valida ni cambia nada. `apply` es la misma validación de Pagos,
 * con su permiso, después de volver a comprobar el aviso.
 *
 * La tienda y la persona salen del contexto. Lo leído de la foto solo sirve
 * para buscar: sin un aviso auténtico del banco nunca hay «confirmado».
 */
@Injectable()
export class PaymentCheckService {
  private readonly logger = new Logger(PaymentCheckService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly matching: PaymentMatchingService,
    private readonly attachments: VexiAttachmentsService,
    private readonly receipts: ReceiptReadService,
    private readonly receiptSource: PaymentReceiptSourceService,
    private readonly reuse: PaymentReceiptReuseService,
    private readonly uploads: PaymentReceiptUploadService,
    private readonly actions: PaymentValidationActionsService,
    private readonly blocked: BlockedAttemptRecorder,
    private readonly followUps: PaymentCheckFollowUpQueue,
    private readonly audit: AuditService,
    private readonly holds: PaymentNoticeHoldsService,
  ) {}

  async check(input: PaymentCheckInput): Promise<PaymentCheckResult> {
    const ctx = this.context();
    this.assertPermission(PAYMENT_CHECK_PERMISSION);
    this.assertInput(input);
    // Una venta que no es de esta tienda no existe (404), antes de leer nada.
    if (input.payment_ref) await this.matching.loadMatchablePayment(input.payment_ref);
    const settings = await this.matching.getSettings();
    if (!settings.enabled || !settings.notices_email_enabled || !settings.destination_bank_account_ids.length) {
      return noAnswer('assistant_off');
    }

    const now = new Date();
    let amount: number;
    let asked_at: Date | null = null;
    let sha256: string | null = null;
    let analysis_id: number | null = null;
    let reading: ReceiptHandoffReading | null = null;
    if (input.attachment_id) {
      const photo = await this.readPhoto(ctx.storeId, input.attachment_id);
      sha256 = photo.sha256;
      const base = { attachment_id: input.attachment_id, receipt_sha256: sha256 };
      if (photo.read.status !== 'ready') {
        const reason =
          photo.read.status === 'in_progress' ? 'reading' : photo.read.status === 'unreadable' ? 'unreadable' : 'reading_off';
        return this.unanswered(input, base, noAnswer(reason));
      }
      reading = photo.read.handoff.reading;
      analysis_id = photo.read.handoff.analysis_id;
      const missing = missingFields(reading);
      const saved = { ...base, analysis_id };
      if (reading.not_receipt) return this.unanswered(input, saved, noAnswer('not_receipt'));
      if (reading.amount == null) return this.unanswered(input, saved, noAnswer('missing_amount', { missing }));
      if (missing.includes('confidence')) {
        return this.unanswered(input, saved, noAnswer('unreadable', { missing, asked_amount: reading.amount }));
      }
      const tz = await this.timezone(ctx.storeId);
      asked_at = parseLocalDateTime(reading.occurred_at, tz);
      // Solo la fecha, y de otro día: sin la hora no se puede buscar sin adivinar.
      if (!asked_at && reading.occurred_at && !reading.occurred_at.startsWith(localDateString(now, tz))) {
        return this.unanswered(input, saved, noAnswer('unreadable', { missing, asked_amount: reading.amount }));
      }
      amount = reading.amount;
    } else {
      amount = Math.round((input.amount as number) * 100) / 100;
      asked_at = input.around ? new Date(input.around) : null;
    }

    const until = new Date(now.getTime() + CHECK_FOLLOW_UP_MINUTES * MINUTE);
    const margin = Math.max(1, settings.window_before_minutes || CHECK_RECEIPT_WINDOW_MINUTES) * MINUTE;
    const from = asked_at ? new Date(asked_at.getTime() - margin) : new Date(now.getTime() - CHECK_LOOKBACK_MINUTES * MINUTE);
    const to = asked_at ? new Date(asked_at.getTime() + margin) : until;
    const row = await this.prisma.payment_checks.create({
      data: {
        store_id: ctx.storeId,
        user_id: ctx.userId,
        channel: input.channel,
        attachment_id: input.attachment_id ?? null,
        receipt_sha256: sha256,
        analysis_id,
        payment_ref: input.payment_ref ?? null,
        amount,
        asked_at,
        window_from: from,
        window_to: to,
        status: 'pending',
        answer: {},
        follow_up_until: until,
      },
    });
    const result = await this.evaluate(row, reading, settings);
    if (reading?.edit_signals?.length) {
      await this.blocked.record({
        reason: 'edit_signals',
        channel: input.channel,
        amount,
        check_id: row.id,
        receipt_sha256: sha256,
      });
    }
    await this.auditAnswer(ctx, row.id, input.channel, result);
    if (result.outcome === 'answered' && result.follow_up_until) await this.followUps.schedule(row.id);
    return result;
  }

  /** La misma consulta, puesta al día. Solo la ve quien preguntó. */
  async get(id: number): Promise<PaymentCheckResult> {
    this.assertPermission(PAYMENT_CHECK_PERMISSION);
    const row = await this.ownRow(id);
    return this.refresh(row);
  }

  /**
   * De varios pagos iguales, la persona dice cuál es. Es la MISMA consulta: conserva
   * su comprobante, que al aplicar se revisa y queda en la venta. Puede corregirse
   * mientras no se haya aplicado.
   */
  async pick(id: number, noticeId: number): Promise<PaymentCheckResult> {
    this.assertPermission(PAYMENT_CHECK_PERMISSION);
    const row = await this.ownRow(id);
    if (row.applied_payment_ref) return row.answer as unknown as PaymentCheckResult;
    const settings = await this.matching.getSettings();
    if (!settings.enabled || !settings.notices_email_enabled || !settings.destination_bank_account_ids.length) {
      return noAnswer('assistant_off');
    }
    const offered = row.status === 'several_matches' || !!pickedIn(row);
    const reading = await this.readingOf(row);
    const [notice] =
      offered && row.amount != null && row.window_from && row.window_to
        ? await this.loadNotices(
            { id: noticeId, amount: row.amount, occurred_at: { gte: row.window_from, lte: row.window_to } },
            settings,
            receiptAccounts(reading, await this.accounts(settings)),
          )
        : [];
    if (!notice || !isAuthentic(notice)) throw new VendixHttpException(ErrorCodes.PAYVAL_CHECK_NOT_CONFIRMED);
    return this.evaluate(row, reading, settings, noticeId);
  }

  /** La respuesta en palabras, con la hora de la tienda. */
  async describe(result: PaymentCheckResult, offer_apply = true): Promise<string> {
    const { storeId } = this.context();
    return describeCheck(result, { tz: await this.timezone(storeId), can_validate: this.can(VALIDATE_PERMISSION), offer_apply });
  }

  /** Revisión del trabajo de seguimiento. `settled` = dejó de esperar en ESTA revisión. */
  async followUp(
    id: number,
    retry = false,
  ): Promise<{ settled: boolean; waiting: boolean; answer: PaymentCheckResult | null; row: Row | null }> {
    const row = await this.prisma.payment_checks.findFirst({ where: { id } });
    if (row?.settled_at && retry) {
      return { settled: true, waiting: false, answer: row.answer as unknown as PaymentCheckResult, row };
    }
    if (!row || row.settled_at) return { settled: false, waiting: false, answer: null, row };
    const result = await this.refresh(row);
    const waiting = result.outcome === 'answered' && !!result.follow_up_until;
    return { settled: !waiting, waiting, answer: result, row };
  }

  /**
   * Lo aplica a la venta con la validación de siempre. Nunca se salta sus advertencias.
   * `unattended`: se aplicó sin pantalla (WhatsApp); avisa al equipo que cobró para que saque el ticket.
   */
  async apply(
    id: number,
    paymentRef: string,
    { unattended = false }: { unattended?: boolean } = {},
  ): Promise<PaymentCheckAnswer> {
    this.assertPermission(PAYMENT_CHECK_PERMISSION);
    if (!this.can(VALIDATE_PERMISSION)) throw new VendixHttpException(ErrorCodes.PAYVAL_CHECK_APPLY_FORBIDDEN);
    parseValidatableRef(paymentRef);
    const row = await this.ownRow(id);
    return this.withReceiptLock(row, () => this.applyRow(row, paymentRef, unattended));
  }

  /**
   * Un comprobante se aplica de a una venta por vez en la tienda: con dos pagos
   * iguales, dos cajeros no lo usan a la vez en dos ventas. Dos fotos distintas de la
   * misma transferencia se reconocen por la referencia y el valor. El cobro escribe en sus
   * propias conexiones y termina antes que esta transacción; si está ocupado no espera.
   */
  private async withReceiptLock<T>(row: Row, run: () => Promise<T>): Promise<T> {
    if (!row.receipt_sha256) return run();
    const reference = normalizeReference((await this.readingOf(row))?.reference);
    const keys = [`payment_check_receipt:${row.store_id}:${row.receipt_sha256}`];
    if (reference.length >= MIN_REFERENCE_LENGTH) keys.push(`payment_check_reference:${row.store_id}:${reference}:${Number(row.amount)}`);
    let started = false;
    let done: { result: T } | null = null;
    try {
      await this.prisma.$transaction(
        async (tx: Prisma.TransactionClient) => {
          for (const key of keys) {
            const [lock] = await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) AS locked`;
            if (!lock?.locked) throw new VendixHttpException(ErrorCodes.PAYVAL_CHECK_IN_PROGRESS);
          }
          started = true;
          done = { result: await run() };
        },
        { timeout: APPLY_LOCK_MS },
      );
    } catch (error) {
      // Ya quedó cobrado: que falle el cierre de la reserva no lo convierte en error.
      if (!done) {
        // Sin conexión libre para reservar: no se cobró nada.
        if (!started && (error as { code?: string } | null)?.code === 'P2028') throw new VendixHttpException(ErrorCodes.PAYVAL_CHECK_IN_PROGRESS);
        throw error;
      }
    }
    return (done as unknown as { result: T }).result;
  }

  private async applyRow(row: Row, paymentRef: string, unattended: boolean): Promise<PaymentCheckAnswer> {
    const ctx = this.context();
    const parsed = parseValidatableRef(paymentRef);
    if (row.applied_payment_ref === paymentRef && (await this.isCharged(paymentRef))) {
      // Repetida (otra pestaña): aquí no se cobró. Quien perdió la respuesta lee su ticket en `get`.
      const { ticket_cobro: _printed, ...answer } = row.answer as unknown as PaymentCheckAnswer;
      return answer;
    }
    if (row.applied_payment_ref || row.status !== 'confirmed' || !row.notice_id) {
      throw new VendixHttpException(ErrorCodes.PAYVAL_CHECK_NOT_CONFIRMED);
    }
    const payment = await this.matching.loadMatchablePayment(paymentRef);
    const settings = await this.matching.getSettings();
    if (!settings.enabled || !settings.notices_email_enabled) {
      throw new VendixHttpException(ErrorCodes.PAYVAL_CHECK_NOT_CONFIRMED);
    }

    // La respuesta pudo envejecer: se vuelve a mirar el mismo aviso.
    const [notice] = await this.loadNotices({ id: row.notice_id }, settings, await this.accounts(settings));
    const amount = Number(row.amount);
    const origin = { channel: row.channel as PaymentCheckChannel, check_id: row.id, receipt_sha256: row.receipt_sha256 };
    const conflicting = notice?.use ? `${notice.use.source_type}:${notice.use.source_id}` : null;
    // Reservado para ESTA venta: otra solicitud la está cobrando, ya la cobró o se cayó a la mitad.
    const own = conflicting === paymentRef;
    if (notice?.use && !own) {
      await this.blocked.record({
        ...origin, reason: 'already_used', amount, notice_amount: notice.amount, notice_id: notice.id,
        payment_ref: paymentRef, conflicting_payment_ref: conflicting,
      });
      throw new VendixHttpException(ErrorCodes.PAYVAL_NOTICE_ALREADY_USED, undefined, {
        payment_ref: conflicting,
        used_at: notice.use.used_at,
      });
    }
    if (!notice || !(own ? isAuthentic(notice) : isFree(notice))) throw new VendixHttpException(ErrorCodes.PAYVAL_CHECK_NOT_CONFIRMED);
    if (Math.abs(payment.amount - notice.amount) >= 0.01) {
      await this.blocked.record({
        ...origin, reason: 'amount_mismatch', amount: payment.amount, notice_amount: notice.amount,
        notice_id: notice.id, payment_ref: paymentRef,
      });
      throw new VendixHttpException(ErrorCodes.PAYVAL_CHECK_SALE_MISMATCH);
    }

    // Reservar no es cobrar: solo se responde «aplicado» si la venta quedó cobrada.
    let warning = false;
    let ticket: ChargeTicketRef | undefined;
    if (!(own && (await this.isCharged(paymentRef)))) {
      await this.assertReceiptUnused(row, paymentRef, notice, origin);
      ({ warning, ticket } = await this.charge(paymentRef, notice.id, origin, unattended));
    }

    const label = (await this.saleLabels([payment])).get(paymentRef) ?? paymentRef;
    const answer: PaymentCheckAnswer = {
      ...(row.answer as unknown as PaymentCheckAnswer),
      sale_options: [],
      can_apply: false,
      applied_to: { payment_ref: paymentRef, order_label: label },
      ...(warning ? { warning } : {}),
      // Se guarda: si se pierde esta respuesta, al releer la consulta todavía sale el ticket.
      ...(ticket ? { ticket_cobro: ticket } : {}),
    };
    // El cobro ya quedó: lo que sigue no puede deshacerlo ni esconderlo, y si un paso falla el otro se hace igual.
    await this.afterCharge(row.id, () =>
      this.prisma.payment_checks.updateMany({
        // Si la cobró otra pestaña, no se borra el ticket que ella guardó.
        where: { id: row.id, ...(ticket ? {} : { applied_payment_ref: null }) },
        data: { applied_payment_ref: paymentRef, applied_at: new Date(), answer: answer as unknown as Prisma.InputJsonValue },
      }),
    );
    if (row.attachment_id && row.receipt_sha256) {
      await this.afterCharge(row.id, () => this.keepReceipt(row, parsed, paymentRef, ctx.storeId));
    }
    return answer;
  }

  private async afterCharge(checkId: number, step: () => Promise<unknown>): Promise<void> {
    try {
      await step();
    } catch (error) {
      this.logger.warn(`PAYVAL_CHECK apply follow-up failed check=${checkId}: ${(error as Error)?.message}`);
    }
  }

  /**
   * La validación de Pagos. Si otra solicitud ya cobró esta venta con este aviso, también es éxito.
   * `true`: cobrada, pero un paso posterior falló y hay que revisar la venta.
   */
  private async charge(
    paymentRef: string,
    noticeId: number,
    check: { channel: PaymentCheckChannel; check_id: number; receipt_sha256: string | null },
    unattended: boolean,
  ): Promise<{ warning: boolean; ticket?: ChargeTicketRef }> {
    try {
      const result = await this.actions.validate(paymentRef, { notice_id: noticeId, check, ...(unattended && { unattended }) });
      const { order_id, payment_id, await_payment, invoice } = result as Partial<ChargeTicketRef>;
      return {
        warning: !!result.warning,
        // Sin campos vacíos: lo guardado al releer debe ser igual a esta respuesta.
        ...(order_id
          ? {
              ticket: {
                order_id,
                payment_id,
                ...(await_payment !== undefined && { await_payment }),
                ...(invoice === false && { invoice }),
              },
            }
          : {}),
      };
    } catch (error) {
      if (!(error instanceof VendixHttpException)) throw error;
      const use = await this.prisma.bank_payment_notice_uses.findFirst({ where: { notice_id: noticeId } });
      const own = !!use && `${use.source_type}:${use.source_id}` === paymentRef;
      if (own && (await this.isCharged(paymentRef))) return { warning: false };
      if (error.errorCode === ErrorCodes.PAYVAL_NOTICE_ALREADY_USED.code) {
        const { details } = error.getResponse() as { details?: { payment_ref?: string } };
        if (details?.payment_ref === paymentRef) throw new VendixHttpException(ErrorCodes.PAYVAL_CHECK_IN_PROGRESS);
      }
      if (REVIEW_CODES.has(error.errorCode)) {
        throw new VendixHttpException(ErrorCodes.PAYVAL_CHECK_NEEDS_REVIEW, undefined, {
          payment_ref: paymentRef,
          reason: error.errorCode,
          route: `/admin/payments/detail/${paymentRef}`,
        });
      }
      throw error;
    }
  }

  /** El comprobante pudo respaldar otra venta después de la respuesta. */
  private async assertReceiptUnused(
    row: Row,
    paymentRef: string,
    notice: CheckNotice,
    origin: { channel: PaymentCheckChannel; check_id: number; receipt_sha256: string | null },
  ): Promise<void> {
    if (!row.receipt_sha256) return;
    const used = await this.receiptUse(row.receipt_sha256, await this.readingOf(row), paymentRef);
    if (!used || used.payment_ref === paymentRef) return;
    await this.blocked.record({
      ...origin, reason: 'already_used', amount: Number(row.amount), notice_amount: notice.amount, notice_id: notice.id,
      payment_ref: paymentRef, conflicting_payment_ref: used.payment_ref,
    });
    throw new VendixHttpException(ErrorCodes.PAYVAL_CHECK_RECEIPT_USED, undefined, {
      payment_ref: used.payment_ref,
      used_at: used.used_at,
    });
  }

  // ---------------------------------------------------------------- respuesta

  private async refresh(row: Row): Promise<PaymentCheckResult> {
    if (row.applied_payment_ref || row.amount == null || !row.window_from) return row.answer as unknown as PaymentCheckResult;
    const settings = await this.matching.getSettings();
    if (!settings.enabled || !settings.notices_email_enabled || !settings.destination_bank_account_ids.length) {
      return noAnswer('assistant_off');
    }
    return this.evaluate(row, await this.readingOf(row), settings);
  }

  private async readingOf(row: Row): Promise<ReceiptHandoffReading | null> {
    if (!row.analysis_id) return null;
    const analysis = await this.prisma.payment_ai_analyses.findFirst({ where: { id: row.analysis_id }, select: { result: true } });
    return (analysis?.result as unknown as ReceiptHandoffReading | undefined) ?? null;
  }

  private async evaluate(
    row: Row,
    reading: ReceiptHandoffReading | null,
    settings: ResolvedAssistantSettings,
    picked: number | null = pickedIn(row),
  ): Promise<PaymentCheckResult> {
    const subject: Subject = {
      id: row.id,
      channel: row.channel as PaymentCheckChannel,
      amount: Number(row.amount),
      asked_at: row.asked_at,
      from: row.window_from as Date,
      to: row.window_to as Date,
      sha256: row.receipt_sha256,
      reading,
      payment_ref: row.payment_ref,
      pinned: picked ?? (row.status === 'confirmed' ? row.notice_id : null),
      picked,
      known_used: row.status === 'already_used' && !maybeOtherIn(row) ? row.notice_id : null,
      follow_up_until: row.follow_up_until,
    };
    const accounts = await this.accounts(settings);
    const sale = subject.payment_ref ? await this.matching.loadMatchablePayment(subject.payment_ref) : null;

    const receiptUse = subject.sha256 ? await this.receiptUse(subject.sha256, reading, subject.payment_ref) : null;
    let onlyRef = subject.payment_ref;
    let decision: CheckDecision;
    let used: Used | null = null;
    let held: Held | null = null;
    if (receiptUse) {
      used = receiptUse;
      const [notice] = receiptUse.notice_id ? await this.loadNotices({ id: receiptUse.notice_id }, settings, accounts) : [];
      decision = notice ? { status: 'already_used', notice } : { status: 'pending', untrusted: false };
    } else {
      decision = await this.decide(subject, settings, accounts);
      if (decision.status === 'already_used' && decision.notice.use) {
        const { source_type, source_id, used_at, used_by_user_id } = decision.notice.use;
        const ref = `${source_type}:${source_id}`;
        if (await this.isUnfinished(subject, ref, used_at)) {
          decision = { status: 'confirmed', notice: decision.notice };
          onlyRef = ref;
        } else {
          used = { payment_ref: ref, used_at, used_by_user_id, automatic: used_by_user_id == null };
        }
      }
      held = await this.heldFor(subject, decision, accounts);
      // El del valor exacto espera tienda: el de otro valor no es el que preguntan.
      if (held && decision.status === 'mismatch') decision = { status: 'pending', untrusted: false };
    }
    if (decision.status === 'several_matches') {
      const several = noAnswer('several_matches', {
        check_id: row.id,
        matches: decision.matches,
        asked_amount: subject.amount,
        missing: reading && !subject.asked_at ? ['occurred_at'] : [],
      });
      await this.save(row, several, { status: 'several_matches', notice_id: null, follow_up_until: null });
      return several;
    }

    const answer = await this.toAnswer(subject, decision, used, sale, onlyRef, held);
    await this.save(row, answer, {
      status: answer.status,
      notice_id: answer.bank_notice?.notice_id ?? null,
      follow_up_until: answer.follow_up_until ? subject.follow_up_until : null,
    });
    await this.recordBlocked(subject, answer, !row.settled_at);
    return answer;
  }

  /**
   * El aviso está reservado para una venta que sigue por validar: el cobro va en
   * camino o se cayó a la mitad. No está usado; solo se puede aplicar a ESA venta.
   */
  private async isUnfinished(subject: Subject, ref: string, usedAt: Date): Promise<boolean> {
    if (subject.payment_ref && subject.payment_ref !== ref) return false;
    if (!subject.pinned && Date.now() - usedAt.getTime() <= CLAIM_STALE_MS) return false;
    return this.matching.isPendingValidation(ref).catch(() => false);
  }

  private async decide(subject: Subject, settings: ResolvedAssistantSettings, accounts: CheckAccount[]): Promise<CheckDecision> {
    if (subject.pinned) {
      const [notice] = await this.loadNotices({ id: subject.pinned }, settings, accounts);
      if (notice?.use && isAuthentic(notice)) return { status: 'already_used', notice };
      if (notice && isFree(notice)) return { status: 'confirmed', notice };
      // El que eligió la persona ya no sirve: no se cambia solo por el de otro cliente.
      if (subject.picked) return { status: 'pending', untrusted: true };
    }
    if (subject.known_used) {
      const [notice] = await this.loadNotices({ id: subject.known_used }, settings, accounts);
      if (notice?.use && isAuthentic(notice)) return { status: 'already_used', notice };
    }
    const occurred_at = { gte: subject.from, lte: subject.to };
    // Los del valor preguntado van aparte: ningún otro movimiento los deja por fuera del tope.
    const same = await this.loadNotices({ occurred_at, amount: subject.amount }, settings, accounts);
    const others = subject.reading ? await this.loadNotices({ occurred_at, amount: { not: subject.amount } }, settings, accounts) : [];
    return decideCheck(subject, [...same, ...others], accounts);
  }

  /**
   * ¿El pago que no aparece llegó por un correo de varias tiendas y espera que digan
   * de cuál es (QUI-1467)? No confirma nada: solo evita decir que el banco no avisó.
   */
  private async heldFor(subject: Subject, decision: CheckDecision, accounts: CheckAccount[]): Promise<Held | null> {
    const missing = decision.status === 'pending' && !decision.untrusted;
    const doubtful =
      (decision.status === 'already_used' && !!decision.maybe_other) || (decision.status === 'mismatch' && !!decision.notice);
    if ((!missing && !doubtful) || subject.reading?.rejected || subject.reading?.scheduled) return null;
    const destination = receiptAccounts(subject.reading, accounts);
    const waiting = (await this.holds.mayBeFromHere(subject.amount, subject.from, subject.to)).filter((notice) =>
      heldReachesStore(notice, destination),
    );
    const trusted = waiting.some(
      (notice) =>
        notice.status === 'unassigned' && notice.parse_status === 'template' && notice.signature_verified && notice.forwarder_authorized,
    );
    return trusted || (missing && waiting.length) ? { trusted } : null;
  }

  private async toAnswer(
    subject: Subject,
    decision: Exclude<CheckDecision, { status: 'several_matches' }>,
    used: Used | null,
    sale: LoadedPayment | null,
    onlyRef: string | null,
    held: Held | null,
  ): Promise<PaymentCheckAnswer> {
    const notice = 'notice' in decision ? decision.notice : null;
    const saleDiffers = !used && !!sale && Math.abs(sale.amount - subject.amount) >= 0.01;
    const status = used ? 'already_used' : saleDiffers ? 'mismatch' : decision.status;
    const receipt_state = subject.reading?.rejected ? 'rejected' : subject.reading?.scheduled ? 'scheduled' : null;
    const untrusted = decision.status === 'pending' && (decision.untrusted || (!!held && !held.trusted));
    const maybeOther = status === 'already_used' && decision.status === 'already_used' && !!decision.maybe_other;
    const awaitingStore = !!held && (status === 'pending' || maybeOther);
    const open = maybeOther || (status === 'pending' && !receipt_state && !untrusted);
    const waiting = open && !!subject.follow_up_until && subject.follow_up_until > new Date();
    const options = status === 'confirmed' && this.can(VALIDATE_PERMISSION) ? await this.saleOptions(subject.amount, onlyRef) : [];
    return {
      outcome: 'answered',
      check_id: subject.id,
      status,
      asked_amount: subject.amount,
      bank_notice: notice && {
        notice_id: notice.id,
        amount: notice.amount,
        occurred_at: notice.occurred_at.toISOString(),
        bank: bankLabel(notice.bank),
        payer_name: notice.payer_name,
        payer_bank: notice.payer_bank,
        account_last4: notice.destination_account_last4,
      },
      used_in: used && (await this.describeUse(used, subject.payment_ref)),
      differences: saleDiffers
        ? [{ field: 'amount', asked: String(subject.amount), bank: notice ? String(notice.amount) : null, sale: String(sale?.amount) }]
        : !used && decision.status === 'mismatch'
          ? decision.differences
          : [],
      sale_options: options,
      can_apply: options.length > 0,
      follow_up_until: waiting ? (subject.follow_up_until as Date).toISOString() : null,
      untrusted_notice: untrusted,
      receipt_state,
      applied_to: null,
      ...(subject.picked ? { picked_notice_id: subject.picked } : {}),
      ...(maybeOther ? { maybe_other: true } : {}),
      ...(awaitingStore ? { awaiting_store: true } : {}),
    };
  }

  /** Solo escribe si algo cambió: la pantalla pregunta cada pocos segundos. */
  private async save(
    row: Row,
    answer: PaymentCheckResult,
    patch: { status: string; notice_id: number | null; follow_up_until: Date | null },
  ): Promise<void> {
    const settled = patch.follow_up_until ? null : (row.settled_at ?? new Date());
    const answered = !!Object.keys(row.answer as object).length;
    const sameWait = awaitingStoreIn(row.answer) === awaitingStoreIn(answer);
    const same =
      sameWait && row.status === patch.status && row.notice_id === patch.notice_id && !!row.settled_at === !!settled && answered;
    if (same) return;
    const { count } = await this.prisma.payment_checks.updateMany({
      // Si alguien la aplicó o la actualizó mientras tanto, su respuesta no se pisa.
      where: { id: row.id, applied_payment_ref: null, status: row.status },
      data: { status: patch.status, notice_id: patch.notice_id, settled_at: settled, answer: answer as unknown as Prisma.InputJsonValue },
    });
    // El historial guarda también en qué terminó, no solo la primera respuesta.
    if (count && answered && row.status !== patch.status) {
      await this.auditAnswer(this.context(), row.id, row.channel as PaymentCheckChannel, answer);
    }
  }

  private async recordBlocked(subject: Subject, answer: PaymentCheckAnswer, firstSettle: boolean): Promise<void> {
    const base = {
      channel: subject.channel,
      amount: subject.amount,
      notice_amount: answer.bank_notice?.amount ?? null,
      notice_id: answer.bank_notice?.notice_id ?? null,
      payment_ref: subject.payment_ref,
      check_id: subject.id,
      receipt_sha256: subject.sha256,
    };
    if (answer.status === 'confirmed') await this.blocked.resolveMissingNotice(base);
    // Con un aviso que espera tienda no se sabe si falta: no es un intento frenado.
    if (!firstSettle || answer.follow_up_until || answer.awaiting_store) return;
    // Preguntar dos veces por el mismo pago no es un intento: hace falta OTRA venta.
    if (answer.status === 'already_used' && subject.payment_ref && !answer.used_in?.same_payment) {
      await this.blocked.record({ ...base, reason: 'already_used', conflicting_payment_ref: answer.used_in?.payment_ref });
    }
    if (answer.status === 'mismatch' && answer.differences.some((d) => d.field === 'amount')) {
      await this.blocked.record({ ...base, reason: 'amount_mismatch' });
    }
    const expired = answer.status === 'pending' && !answer.follow_up_until && !answer.untrusted_notice && !answer.receipt_state;
    if (expired && (subject.sha256 || subject.payment_ref)) await this.blocked.record({ ...base, reason: 'no_bank_notice' });
  }

  private async unanswered(
    input: PaymentCheckInput,
    data: { attachment_id: string; receipt_sha256: string; analysis_id?: number },
    result: PaymentCheckNoAnswer,
  ): Promise<PaymentCheckNoAnswer> {
    // Sigue leyéndose: aún no hay una respuesta que guardar.
    if (result.reason === 'reading') return result;
    const ctx = this.context();
    const row = await this.prisma.payment_checks.create({
      data: {
        ...data,
        store_id: ctx.storeId,
        user_id: ctx.userId,
        channel: input.channel,
        payment_ref: input.payment_ref ?? null,
        amount: result.asked_amount,
        status: result.reason,
        answer: result as unknown as Prisma.InputJsonValue,
        settled_at: new Date(),
      },
    });
    await this.auditAnswer(ctx, row.id, input.channel, result);
    return result;
  }

  // ---------------------------------------------------------------- lecturas

  private async readPhoto(storeId: number, attachmentId: string): Promise<{ sha256: string; read: ReadOnceDetail }> {
    // `read` solo devuelve archivos de esta tienda y de esta persona.
    const file = await this.attachments.read(attachmentId);
    const sha256 = createHash('sha256').update(file.buffer).digest('hex');
    const once = () =>
      this.receipts.readOnce({
        store_id: storeId,
        sha256,
        retry_incomplete: true,
        load: async () => ({
          buffer: file.buffer,
          mimetype: file.mime_type,
          size: file.buffer.length,
          originalname: file.original_name,
        }),
      });
    let read = await once();
    for (let i = 0; read.status === 'in_progress' && i < READING_POLLS; i += 1) {
      await this.wait(READING_POLL_MS);
      read = await once();
    }
    return { sha256, read };
  }

  protected wait(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** Avisos de esta tienda que llegaron a una de sus cuentas de destino. */
  private async loadNotices(
    where: Prisma.bank_payment_noticesWhereInput,
    settings: ResolvedAssistantSettings,
    accounts: CheckAccount[],
  ): Promise<CheckNotice[]> {
    const rows = await this.prisma.bank_payment_notices.findMany({
      where: { ...where, status: { in: ['unassigned', 'untrusted', 'assigned'] } },
      select: {
        id: true,
        status: true,
        parse_status: true,
        signature_verified: true,
        forwarder_authorized: true,
        bank: true,
        amount: true,
        occurred_at: true,
        payer_name: true,
        payer_bank: true,
        reference: true,
        destination_account_last4: true,
        // La cuenta de Nequi se comprueba con las del correo por el que entró (QUI-1467).
        source_id: true,
        use: { select: { source_type: true, source_id: true, used_at: true, used_by_user_id: true } },
      },
      // Si se llega al tope, quedan los recién llegados.
      orderBy: { id: 'desc' },
      take: 200,
    });
    const complete = rows.flatMap((row) =>
      row.amount == null || !row.occurred_at ? [] : [{ ...row, amount: Number(row.amount), occurred_at: row.occurred_at }],
    );
    return (await this.matching.withProvenAccount<CheckNotice>(complete, settings)).filter((notice) => reachesStore(notice, accounts));
  }

  private async accounts(settings: ResolvedAssistantSettings): Promise<CheckAccount[]> {
    return this.prisma.bank_accounts.findMany({
      where: { id: { in: settings.destination_bank_account_ids } },
      select: { account_number: true, bre_b_key: true, bank_name: true, bank_code: true },
    });
  }

  /**
   * ¿Este comprobante ya respaldó un pago cobrado de la tienda? La misma regla de
   * Pagos: mismo archivo, o misma referencia y valor en otra foto. Si uno de ellos
   * es la venta por la que se pregunta, gana ese.
   */
  private async receiptUse(
    sha256: string,
    reading: ReceiptHandoffReading | null,
    askedRef: string | null,
  ): Promise<(Used & { notice_id: number | null }) | null> {
    const [prints, applied] = await Promise.all([
      this.reuse.matches(sha256, reading),
      this.prisma.payment_checks.findMany({
        where: { receipt_sha256: sha256, applied_payment_ref: { not: null } },
        select: { applied_payment_ref: true },
        take: 20,
      }),
    ]);
    const charged = await this.chargedPayments([
      ...new Set([...prints.map((print) => print.ref), ...applied.map((row) => row.applied_payment_ref as string)]),
    ]);
    const own = charged.find((use) => use.payment_ref === askedRef);
    // Cobrada pero por verificar (QUI-1488): su propio comprobante no cuenta como ya usado.
    if (own && (await this.matching.isPendingValidation(own.payment_ref).catch(() => false))) {
      return charged.find((use) => use !== own) ?? null;
    }
    return own ?? charged[0] ?? null;
  }

  private async isCharged(ref: string): Promise<boolean> {
    return (await this.chargedPayments([ref])).length > 0;
  }

  /**
   * Los que de verdad quedaron cobrados, desde Pagos o desde la orden, del más
   * viejo al más nuevo. Uno anulado no cuenta; uno devuelto sí: esa plata ya se usó.
   */
  private async chargedPayments(refs: string[]): Promise<Array<Used & { notice_id: number | null }>> {
    if (!refs.length) return [];
    const parsed = refs.map((ref) => parseValidatableRef(ref));
    const ids = (type: string) => parsed.filter((p) => p.source_type === type).map((p) => p.source_id);
    const [payments, requests, records] = await Promise.all([
      this.prisma.payments.findMany({
        where: {
          id: { in: ids('order_payment') },
          orders: { store_id: this.context().storeId },
          state: { in: ['succeeded', 'captured', 'refunded', 'partially_refunded'] },
        },
        select: { id: true, paid_at: true, updated_at: true, collected_by_user_id: true },
      }),
      this.prisma.payment_requests.findMany({
        where: { id: { in: ids('payment_request') }, status: 'paid' },
        select: { id: true, paid_at: true, updated_at: true, confirmed_by_user_id: true },
      }),
      this.prisma.payment_validation_records.findMany({
        where: { status: 'validated', OR: parsed.map(({ source_type, source_id }) => ({ source_type, source_id })) },
        select: {
          source_type: true, source_id: true, notice_id: true, validated_at: true, validated_by_user_id: true, validation_source: true,
        },
      }),
    ]);
    const charged = [
      ...payments.map((p) => ({ ref: `order_payment:${p.id}`, at: p.paid_at ?? p.updated_at, by: p.collected_by_user_id })),
      ...requests.map((r) => ({ ref: `payment_request:${r.id}`, at: r.paid_at ?? r.updated_at, by: r.confirmed_by_user_id })),
      // Los demás orígenes solo llegan aquí ya cobrados.
      ...records
        .filter((r) => r.source_type !== 'order_payment' && r.source_type !== 'payment_request')
        .map((r) => ({ ref: `${r.source_type}:${r.source_id}`, at: r.validated_at, by: r.validated_by_user_id })),
    ];
    return charged
      .map(({ ref, at, by }) => {
        const record = records.find((r) => `${r.source_type}:${r.source_id}` === ref);
        return {
          payment_ref: ref,
          used_at: record?.validated_at ?? at ?? new Date(),
          used_by_user_id: record?.validated_by_user_id ?? by,
          automatic: record?.validation_source === 'assistant',
          notice_id: record?.notice_id ?? null,
        };
      })
      .sort((a, b) => a.used_at.getTime() - b.used_at.getTime());
  }

  private async describeUse(used: Used, askedRef: string | null): Promise<NonNullable<PaymentCheckAnswer['used_in']>> {
    const payment = await this.matching.loadMatchablePayment(used.payment_ref).catch(() => null);
    const user = used.used_by_user_id
      ? await this.prisma.users.findFirst({
          where: { id: used.used_by_user_id },
          select: { first_name: true, last_name: true },
        })
      : null;
    return {
      payment_ref: used.payment_ref,
      order_label: (payment && (await this.saleLabels([payment])).get(used.payment_ref)) ?? 'Otra venta',
      used_at: new Date(used.used_at).toISOString(),
      used_by:
        [user?.first_name, user?.last_name].filter(Boolean).join(' ').trim() || (used.automatic ? null : 'alguien de la tienda'),
      same_payment: used.payment_ref === askedRef,
    };
  }

  /** Ventas por validar con ese valor exacto; la indicada, si se preguntó por una. */
  private async saleOptions(amount: number, onlyRef: string | null): Promise<PaymentCheckSaleOption[]> {
    const pending = (await this.matching.loadPendingPayments({ from: new Date(Date.now() - COLLECTED_OPTIONS_MS) }))
      .filter((p) => Math.abs(p.amount - amount) < 0.01 && (!onlyRef || p.ref === onlyRef))
      .sort((a, b) => b.registered_at.getTime() - a.registered_at.getTime())
      .slice(0, MAX_SALE_OPTIONS);
    const [labels, notes] = await Promise.all([
      this.saleLabels(pending),
      this.matching.receiptAmountNotes(pending, amount),
    ]);
    return pending.map((p) => ({
      payment_ref: p.ref,
      order_label: labels.get(p.ref) ?? p.ref,
      amount: p.amount,
      registered_at: p.registered_at.toISOString(),
      ...(notes.has(p.ref) ? { receipt_warning: notes.get(p.ref) } : {}),
    }));
  }

  /** «Mesa 12», «Orden #A-104», «Anticipo #7» o «Abono de separado #3». */
  private async saleLabels(payments: LoadedPayment[]): Promise<Map<string, string>> {
    const labels = new Map<string, string>();
    const orderIds = payments.flatMap((p) => (p.order_id ? [p.order_id] : []));
    const [orders, sessions] = await Promise.all([
      this.prisma.orders.findMany({ where: { id: { in: orderIds } }, select: { id: true, order_number: true } }),
      this.prisma.table_sessions.findMany({
        where: { order_id: { in: orderIds } },
        select: { order_id: true, table: { select: { name: true } } },
      }),
    ]);
    for (const payment of payments) {
      const table = sessions.find((s) => s.order_id === payment.order_id)?.table?.name?.trim();
      const number = orders.find((o) => o.id === payment.order_id)?.order_number ?? payment.order_id;
      labels.set(
        payment.ref,
        payment.source_type !== 'order_payment'
          ? `${SOURCE_LABELS[payment.source_type]} #${payment.source_id}`
          : table
            ? /^\d/.test(table) ? `Mesa ${table}` : table
            : `Orden #${number}`,
      );
    }
    return labels;
  }

  /** Los mismos bytes quedan como comprobante de la venta: no se vuelve a leer ni a cobrar. */
  private async keepReceipt(
    row: Row,
    parsed: ReturnType<typeof parseValidatableRef>,
    paymentRef: string,
    storeId: number,
  ): Promise<void> {
    const file = await this.attachments.read(row.attachment_id as string);
    const sha256 = createHash('sha256').update(file.buffer).digest('hex');
    if (sha256 !== row.receipt_sha256) return;
    if (parsed.source_type === 'order_payment' && !(await this.receiptSource.load(parsed)).key) {
      await this.uploads.uploadForRef(paymentRef, {
        buffer: file.buffer,
        size: file.buffer.length,
        mimetype: file.mime_type,
        originalname: file.original_name,
      } as Express.Multer.File);
    }
    const analysis = await this.prisma.payment_ai_analyses.findFirst({
      where: { id: row.analysis_id ?? 0, store_id: storeId },
      select: { result: true },
    });
    if (analysis?.result) {
      await this.reuse.record(
        { type: parsed.source_type, id: parsed.source_id },
        sha256,
        analysis.result as unknown as ReceiptHandoffReading,
      );
    }
  }

  // ---------------------------------------------------------------- contexto

  private context(): { storeId: number; userId: number; organizationId: number | undefined } {
    const storeId = RequestContextService.getStoreId();
    const userId = RequestContextService.getUserId();
    if (!storeId || !userId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return { storeId, userId, organizationId: RequestContextService.getOrganizationId() };
  }

  private can(permission: string): boolean {
    return RequestContextService.isSuperAdmin() || !!RequestContextService.getContext()?.permissions?.includes(permission);
  }

  private assertPermission(permission: string): void {
    if (!this.can(permission)) throw new VendixHttpException(ErrorCodes.PAYVAL_CHECK_FORBIDDEN);
  }

  private async ownRow(id: number): Promise<Row> {
    const { storeId, userId } = this.context();
    const row = await this.prisma.payment_checks.findFirst({ where: { id, store_id: storeId, user_id: userId } });
    if (!row) throw new VendixHttpException(ErrorCodes.PAYVAL_CHECK_NOT_FOUND);
    return row;
  }

  private assertInput(input: PaymentCheckInput): void {
    const byAmount = input.amount != null;
    const valid =
      !!input.attachment_id !== byAmount &&
      (!byAmount || (Number.isFinite(input.amount) && (input.amount as number) > 0 && (input.amount as number) <= MAX_AMOUNT)) &&
      (input.around == null || (byAmount && ZONED_ISO.test(input.around) && !Number.isNaN(Date.parse(input.around))));
    if (!valid) throw new VendixHttpException(ErrorCodes.PAYVAL_CHECK_INPUT);
  }

  private async timezone(storeId: number): Promise<string> {
    try {
      return await resolveStoreTimezone(this.prisma, storeId);
    } catch {
      return DEFAULT_STORE_TIMEZONE;
    }
  }

  /** Quién preguntó, por dónde y qué se respondió. Sin nombres ni datos de la foto. */
  private async auditAnswer(
    ctx: { storeId: number; userId: number; organizationId: number | undefined },
    checkId: number,
    channel: PaymentCheckChannel,
    result: PaymentCheckResult,
  ): Promise<void> {
    await this.audit.log({
      userId: ctx.userId,
      storeId: ctx.storeId,
      organizationId: ctx.organizationId,
      action: 'payment_check.answered',
      resource: 'payment_checks',
      resourceId: checkId,
      metadata: {
        channel,
        amount: result.asked_amount,
        answer: answerCode(result),
        notice_id: result.outcome === 'answered' ? (result.bank_notice?.notice_id ?? null) : null,
      },
    });
  }
}

/** Hasta cuándo se ofrece como venta una transferencia ya cobrada por verificar. */
const COLLECTED_OPTIONS_MS = 7 * 24 * 3600_000;

const SOURCE_LABELS: Record<Exclude<PaymentSourceType, 'order_payment'>, string> = {
  payment_request: 'Anticipo',
  layaway_payment: 'Abono de separado',
  lodging_payment: 'Pago de reserva',
  lodging_deposit: 'Depósito de reserva',
  service_deposit: 'Anticipo de reserva',
  ar_payment: 'Abono de cartera',
  route_stop: 'Cobro en ruta',
  wallet_topup: 'Recarga de saldo',
};

/** El pago que la persona ya eligió en esta consulta. */
const pickedIn = (row: Row): number | null => (row.answer as { picked_notice_id?: number } | null)?.picked_notice_id ?? null;

/** Se dijo que hay un pago igual ya usado, sin asegurar que sea el preguntado. */
const maybeOtherIn = (row: Row): boolean => !!(row.answer as { maybe_other?: boolean } | null)?.maybe_other;

const awaitingStoreIn = (answer: unknown): boolean => !!(answer as { awaiting_store?: boolean } | null)?.awaiting_store;

const answerCode = (result: PaymentCheckResult): string => (result.outcome === 'answered' ? result.status : result.reason);

function noAnswer(
  reason: PaymentCheckNoAnswer['reason'],
  extra: Partial<Omit<PaymentCheckNoAnswer, 'outcome' | 'reason'>> = {},
): PaymentCheckNoAnswer {
  return { outcome: 'needs_input', reason, check_id: null, matches: [], asked_amount: null, missing: [], ...extra };
}
