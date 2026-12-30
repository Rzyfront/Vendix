import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { bankNoticesSince } from '../services/bank-connection.util';
import { LoadedPayment, PaymentMatchingService } from '../services/payment-matching.service';
import { lockVerification } from '../services/verification-lock.util';
import { storeScopedTx } from '../auto/store-scoped-tx';
import { resolveTransferVerification } from '../transfer-verification.settings';

const MINUTE = 60_000;
/** Más atrás no se alerta: conectar los avisos no destapa lo viejo. */
const LOOKBACK_MS = 24 * 60 * MINUTE;

/**
 * Desde cuándo se espera el dinero: el cobro o, si el cliente subió su comprobante, esa hora.
 * El pago por QR de una mesa, no antes de que el mesero lo confirme.
 */
const waitingSince = (payment: LoadedPayment): number =>
  Math.max((payment.resubmitted_at ?? payment.registered_at).getTime(), payment.awaiting_since?.getTime() ?? 0);

/**
 * QUI-1488 — «No hemos visto este pago en el banco». Cada minuto revisa las tiendas
 * con avisos del banco conectados. La marca queda en el registro del pago
 * (`alerted_at`), así que reiniciar o correr en dos servidores no repite la alerta.
 * Nunca cancela ni devuelve nada.
 */
@Injectable()
export class UnseenTransfersJob {
  private readonly logger = new Logger(UnseenTransfersJob.name);
  private running = false;

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly matching: PaymentMatchingService,
    private readonly notifications: NotificationsService,
  ) {}

  @Cron('* * * * *')
  async handle(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.sweep();
    } catch (error) {
      this.logger.error(`PAYVAL_UNSEEN sweep failed: ${(error as Error)?.message}`);
    } finally {
      this.running = false;
    }
  }

  async sweep(now = new Date()): Promise<number> {
    // Lectura entre tiendas deliberada: solo quién conectó los avisos.
    const raw = this.prisma.withoutScope();
    const rollout = await raw.transfer_verification_rollout.findFirst({ select: { started_at: true } });
    if (!rollout) return 0;
    const stores = await raw.payment_assistant_settings.findMany({
      where: { enabled: true, notices_email_enabled: true },
      select: { store_id: true, store: { select: { organization_id: true } } },
    });
    let alerted = 0;
    for (const { store_id, store } of stores) {
      try {
        alerted += await RequestContextService.runIsolated(
          { is_super_admin: false, is_owner: false, store_id, organization_id: store?.organization_id ?? undefined },
          () => this.sweepStore(store_id, rollout.started_at, now),
        );
      } catch (error) {
        this.logger.error(`PAYVAL_UNSEEN store=${store_id} failed: ${(error as Error)?.message}`);
      }
    }
    return alerted;
  }

  /** Corre dentro del contexto de UNA tienda. Devuelve cuántos pagos se avisaron. */
  async sweepStore(storeId: number, startedAt: Date, now = new Date()): Promise<number> {
    const connectedAt = await bankNoticesSince(this.prisma, storeId);
    if (!connectedAt) return 0;
    const settings = await this.matching.getSettings();
    const row = await this.prisma.store_settings.findFirst({ where: { store_id: storeId }, select: { settings: true } });
    const { alert_minutes } = resolveTransferVerification(
      (row?.settings as { transfer_verification?: unknown } | null)?.transfer_verification,
    );
    const from = Math.max(connectedAt.getTime(), startedAt.getTime(), now.getTime() - LOOKBACK_MS);
    const to = now.getTime() - alert_minutes * MINUTE;
    if (from > to) return 0;

    const overdue = (await this.matching.loadPendingPayments({ from: new Date(from), to: new Date(to) })).filter(
      (payment) =>
        waitingSince(payment) >= from &&
        waitingSince(payment) <= to &&
        // Un pedido en línea sin comprobante todavía no dice que pagó.
        (payment.collected || payment.awaiting_bank || !!payment.receipt_key || payment.channel === 'pos') &&
        // A una cuenta que el banco no nos avisa no se le puede reclamar.
        (payment.bank_account_id == null || settings.destination_bank_account_ids.includes(payment.bank_account_id)),
    );
    if (!overdue.length) return 0;
    const told = await this.prisma.payment_validation_records.findMany({
      where: {
        store_id: storeId,
        alerted_at: { not: null },
        OR: overdue.map(({ source_type, source_id }) => ({ source_type, source_id })),
      },
      select: { source_type: true, source_id: true },
    });
    const fresh = overdue.filter(
      (payment) => !told.some((r) => r.source_type === payment.source_type && r.source_id === payment.source_id),
    );
    if (!fresh.length) return 0;
    // Con un aviso que le sirve no se puede decir que no lo hemos visto: falta que alguien lo confirme.
    const seen = await this.matching.summarize(fresh);
    const claimed: LoadedPayment[] = [];
    for (const payment of fresh) {
      if (!seen.get(payment.ref) && (await this.claim(storeId, payment, now))) claimed.push(payment);
    }
    if (!claimed.length) return 0;
    try {
      await this.notify(storeId, claimed);
    } catch (error) {
      // Sin aviso enviado, la marca se quita y el siguiente minuto lo reintenta.
      await this.prisma.payment_validation_records.updateMany({
        where: { store_id: storeId, OR: claimed.map(({ source_type, source_id }) => ({ source_type, source_id })) },
        data: { alerted_at: null },
      });
      throw error;
    }
    return claimed.length;
  }

  /** Con el candado del pago: si alguien lo verificó o ya se avisó, no se avisa. */
  private claim(storeId: number, payment: LoadedPayment, now: Date): Promise<boolean> {
    const key = { store_id: storeId, source_type: payment.source_type, source_id: payment.source_id };
    return this.prisma.$transaction(async (tx: any) => {
      await lockVerification(tx, storeId, payment.ref);
      if (!(await new PaymentMatchingService(storeScopedTx(tx, storeId)).isPendingValidation(payment.ref))) return false;
      const { count } = await tx.payment_validation_records.updateMany({
        where: { ...key, alerted_at: null },
        data: { alerted_at: now },
      });
      if (count) return true;
      if (await tx.payment_validation_records.findFirst({ where: key, select: { id: true } })) return false;
      await tx.payment_validation_records.create({ data: { ...key, status: 'pending', alerted_at: now } });
      return true;
    });
  }

  /** Varios a la vez son un solo aviso. */
  private async notify(storeId: number, payments: LoadedPayment[]): Promise<void> {
    const total = payments.reduce((sum, payment) => sum + payment.amount, 0);
    const money = `$${Math.round(total).toLocaleString('es-CO')}`;
    const [first] = payments;
    const single = payments.length === 1;
    const order =
      single && first.order_id
        ? await this.prisma.orders.findFirst({ where: { id: first.order_id }, select: { order_number: true } })
        : null;
    await this.notifications.createAndBroadcast(
      storeId,
      'payment_not_seen',
      single ? 'No hemos visto este pago en el banco' : `No hemos visto ${payments.length} pagos en el banco`,
      single
        ? `Transferencia de ${money}${order?.order_number ? ` de la orden #${order.order_number}` : ''}. Revísala antes de darla por recibida.`
        : `Son transferencias por ${money}. Revísalas antes de darlas por recibidas.`,
      {
        ref: first.ref,
        refs: payments.map((payment) => payment.ref),
        route: single ? `/admin/payments/detail/${first.ref}` : '/admin/payments/queue',
      },
      { rethrow: true },
    );
  }
}
