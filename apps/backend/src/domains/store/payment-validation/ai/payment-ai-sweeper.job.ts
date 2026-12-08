import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { PAYMENT_AI_LIMITS } from '../payment-validation.types';
import { PaymentMatchingService } from '../services/payment-matching.service';
import { jobIdFor } from './payment-ai-signals';
import { PaymentAiQueueService } from './payment-ai-queue.service';
import { PaymentReceiptSourceService } from './payment-receipt-source.service';

/** Páginas de avisos por barrido: acota la consulta aunque haya muchos ya tratados (H6 r1). */
const NOTICE_SWEEP_MAX_PAGES = 20;

interface StoreScope {
  store_id: number;
  organization_id: number | null;
}

/**
 * Barrido de la IA del asistente (QUI-1197 F4, H7): cada 2 minutos encola, por
 * tienda con `enabled && ai_enabled` y como máximo `max_jobs_per_store_per_sweep`:
 *  (a) pagos por validar con comprobante sin lectura para ese comprobante;
 *  (b) un análisis nuevo cuando aparece un aviso candidato distinto al último
 *      analizado (tope de análisis automáticos por comprobante);
 *  (c) avisos `unrecognized` sin extracción mientras exista el original.
 *
 * El `@Cron` solo corre donde corren los demás (la API desmonta los cron en
 * `main.ts`; ver `VENDIX_PROCESS_ROLE`). Registrar, validar y rechazar pagos no
 * esperan nada de esto. El `jobId` lleva el comprobante y el aviso candidato:
 * encolar dos veces lo mismo no duplica nada.
 */
@Injectable()
export class PaymentAiSweeperJob {
  private readonly logger = new Logger(PaymentAiSweeperJob.name);
  private running = false;

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly matching: PaymentMatchingService,
    private readonly receipts: PaymentReceiptSourceService,
    private readonly queue: PaymentAiQueueService,
  ) {}

  @Cron('*/2 * * * *')
  async handle(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.sweep();
    } catch (e) {
      this.logger.error(`PAYVAL_AI sweep failed: ${(e as Error)?.message}`);
    } finally {
      this.running = false;
    }
  }

  /** Tiendas con la IA encendida (lectura entre tiendas deliberada y sin datos del comprobante). */
  async storesWithAi(): Promise<StoreScope[]> {
    const raw = this.prisma.withoutScope();
    const settings = (await raw.payment_assistant_settings.findMany({
      where: { enabled: true, ai_enabled: true },
      select: { store_id: true },
    })) as Array<{ store_id: number }>;
    if (!settings.length) return [];
    const stores = (await raw.stores.findMany({
      where: { id: { in: settings.map((s) => s.store_id) } },
      select: { id: true, organization_id: true },
    })) as Array<{ id: number; organization_id: number | null }>;
    return stores.map((s) => ({ store_id: s.id, organization_id: s.organization_id ?? null }));
  }

  async sweep(): Promise<number> {
    let queued = 0;
    for (const scope of await this.storesWithAi()) {
      try {
        queued += await RequestContextService.runIsolated(
          { is_super_admin: false, is_owner: false, store_id: scope.store_id, organization_id: scope.organization_id ?? undefined },
          () => this.sweepStore(scope),
        );
      } catch (e) {
        this.logger.error(`PAYVAL_AI sweep store=${scope.store_id} failed: ${(e as Error)?.message}`);
      }
    }
    if (queued > 0) this.logger.log(`PAYVAL_AI_SWEEP queued=${queued}`);
    return queued;
  }

  /** Corre dentro del contexto de UNA tienda: todas las consultas quedan acotadas a ella. */
  async sweepStore(scope: StoreScope): Promise<number> {
    const budget = PAYMENT_AI_LIMITS.max_jobs_per_store_per_sweep;
    const settings = await this.matching.getSettings();
    if (!settings.enabled || !settings.ai_enabled) return 0;
    let queued = 0;

    const pending = await this.matching.loadPendingPayments();
    const receipts = await this.receipts.loadMany(pending.map((p) => ({ source_type: p.source_type, source_id: p.source_id })));
    const withReceipt = pending.filter((p) => receipts.get(p.ref)?.key);

    if (withReceipt.length) {
      const rows = (await this.prisma.payment_ai_analyses.findMany({
        where: {
          kind: { in: ['receipt_read', 'classification'] },
          OR: [
            { source_type: 'order_payment', source_id: { in: withReceipt.filter((p) => p.source_type === 'order_payment').map((p) => p.source_id) } },
            { source_type: 'payment_request', source_id: { in: withReceipt.filter((p) => p.source_type === 'payment_request').map((p) => p.source_id) } },
          ],
        },
        select: { kind: true, source_type: true, source_id: true, notice_id: true, status: true, manual: true, created_at: true, updated_at: true },
        orderBy: { id: 'asc' },
      })) as Array<{ kind: string; source_type: string; source_id: number; notice_id: number | null; status: string; manual: boolean; created_at: Date; updated_at: Date }>;
      // Solo cuenta lo hecho para el comprobante actual (desde su subida).
      const rowsOf = (payment: (typeof withReceipt)[number]) => {
        const uploaded = receipts.get(payment.ref)?.uploaded_at?.getTime() ?? 0;
        return rows.filter(
          (r) => r.source_type === payment.source_type && r.source_id === payment.source_id && r.created_at.getTime() >= uploaded,
        );
      };
      // H8 r2: el aviso candidato solo importa para volver a analizar una lectura
      // hecha con tope disponible. Puntuar todos los pendientes cada 2 min no sirve.
      const toScore = withReceipt.filter((p) => {
        const mine = rowsOf(p);
        return (
          mine.some((r) => r.kind === 'receipt_read' && r.status === 'done') &&
          mine.filter((r) => r.kind === 'classification' && !r.manual).length < PAYMENT_AI_LIMITS.max_auto_analyses_per_receipt
        );
      });
      const best: Awaited<ReturnType<PaymentMatchingService['summarize']>> = toScore.length
        ? await this.matching.summarize(toScore)
        : new Map();

      for (const payment of withReceipt) {
        if (queued >= budget) break;
        const info = receipts.get(payment.ref)!;
        const uploaded = info.uploaded_at?.getTime() ?? 0;
        const mine = rowsOf(payment);
        // Verificación independiente (B2): una fila `pending`/`running` que
        // nadie tocó en `stale_claim_ms` quedó cortada (reinicio del worker). Se
        // re-encola: el orquestador la retoma con la MISMA llave de cobro, así
        // que no cobra dos veces.
        const staleBefore = Date.now() - PAYMENT_AI_LIMITS.stale_claim_ms;
        const stale = mine.filter(
          (r) => !r.manual && (r.status === 'pending' || r.status === 'running') && new Date(r.updated_at).getTime() < staleBefore,
        );
        const hasRead = mine.some((r) => r.kind === 'receipt_read');
        const readDone = mine.some((r) => r.kind === 'receipt_read' && r.status === 'done');
        const classified = mine.filter((r) => r.kind === 'classification');
        const target = best.get(payment.ref)?.notice_id ?? null;
        const autoClassified = classified.filter((r) => !r.manual).length;
        const needsClassification =
          readDone &&
          autoClassified < PAYMENT_AI_LIMITS.max_auto_analyses_per_receipt &&
          (classified.length === 0 || (target != null && !classified.some((r) => r.notice_id === target)));
        if (hasRead && !needsClassification && !stale.length) continue;
        const staleMark = stale.length
          ? `:stale:${Math.max(...stale.map((r) => new Date(r.updated_at).getTime()))}`
          : '';
        const key = `pay:${payment.source_type}:${payment.source_id}:${uploaded}:${target ?? 'none'}${staleMark}`;
        await this.queue.enqueue(
          { kind: 'payment', store_id: scope.store_id, organization_id: scope.organization_id, ref: payment.ref },
          jobIdFor(scope.store_id, key),
        );
        queued += 1;
      }
    }

    if (queued < budget) queued += await this.sweepNotices(scope, budget - queued);
    return queued;
  }

  /**
   * (c) Avisos `unrecognized` con el original aún en el bucket y sin extracción.
   * Pagina por id (H6 r1): los que ya se trataron y siguen `unrecognized`
   * (no era transferencia, sin saldo, fallo agotado) no tapan a los nuevos.
   */
  private async sweepNotices(scope: StoreScope, room: number): Promise<number> {
    let queued = 0;
    let afterId = 0;
    for (let page = 0; page < NOTICE_SWEEP_MAX_PAGES && queued < room; page += 1) {
      const candidates = (await this.prisma.bank_payment_notices.findMany({
        where: {
          parse_status: 'unrecognized',
          status: { not: 'discarded' },
          raw_expires_at: { gt: new Date() },
          id: { gt: afterId },
        },
        select: { id: true },
        orderBy: { id: 'asc' },
        take: room * 3,
      })) as Array<{ id: number }>;
      if (!candidates.length) break;
      afterId = candidates[candidates.length - 1].id;
      const done = (await this.prisma.payment_ai_analyses.findMany({
        where: { kind: 'notice_parse', notice_id: { in: candidates.map((c) => c.id) } },
        select: { notice_id: true },
      })) as Array<{ notice_id: number | null }>;
      const handled = new Set(done.map((d) => d.notice_id));
      for (const notice of candidates) {
        if (queued >= room) break;
        if (handled.has(notice.id)) continue;
        await this.queue.enqueue(
          { kind: 'notice', store_id: scope.store_id, organization_id: scope.organization_id, notice_id: notice.id },
          jobIdFor(scope.store_id, `notice:${notice.id}`),
        );
        queued += 1;
      }
      if (candidates.length < room * 3) break;
    }
    return queued;
  }
}
