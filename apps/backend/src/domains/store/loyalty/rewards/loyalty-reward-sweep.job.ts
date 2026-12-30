import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import type { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { LoyaltyLedgerService } from '../ledger/loyalty-ledger.service';
import {
  claimLoyaltyRewardInTx,
  type LoyaltyTx,
  releaseLoyaltyRewardInTx,
  releaseReturnedLoyaltyRewardInTx,
} from './loyalty-reward-claim.util';

const BATCH = 200;
const MINUTE = 60_000;
/** Mientras se cobra, la orden pasa un momento por `processing`. */
const SETTLED_AFTER_MS = 5 * MINUTE;
/** Las devoluciones que confirma la pasarela terminan fuera de la pantalla. */
const REFUNDS_SINCE_MS = 2 * 60 * MINUTE;
const DEBTS_SINCE_MS = 24 * 60 * MINUTE;

const SOLD_STATES = ['processing', 'shipped', 'delivered', 'finished'] as const;

/**
 * QUI-1492 — respaldo cada 5 minutos: pone cada premio como dice su orden cuando esta
 * cambió por un camino que no lo hizo (cancelaciones automáticas, avisos de la pasarela).
 * Corre aunque la función esté apagada: un premio ya apartado nunca queda atascado.
 */
@Injectable()
export class LoyaltyRewardSweepJob {
  private readonly logger = new Logger('loyalty-reward-sweep');
  private running = false;

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly ledger: LoyaltyLedgerService,
  ) {}

  @Cron(CronExpression.EVERY_5_MINUTES)
  async handle(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.run();
    } catch (error) {
      this.logger.error(`No se pudieron revisar los premios: ${(error as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  async run(now = new Date()): Promise<void> {
    const ago = (ms: number) => new Date(now.getTime() - ms);
    await this.eachOrder({ order: { state: 'cancelled' } }, (tx, order) =>
      releaseLoyaltyRewardInTx(tx, { order_id: order.id }),
    );
    await this.eachOrder(
      {
        status: 'reserved',
        order: {
          coupon_id: { not: null },
          updated_at: { lt: ago(SETTLED_AFTER_MS) },
          OR: [
            // Contra entrega y por confirmar: el dinero no ha llegado y sigue apartado.
            { state: { in: [...SOLD_STATES] }, payments: { none: { state: 'pending' } } },
            { payment_form: '2', state: { notIn: ['draft', 'cancelled', 'refunded'] } },
          ],
        },
      },
      (tx, order) =>
        claimLoyaltyRewardInTx(tx, { order_id: order.id, coupon_id: order.coupon_id!, settled: true }),
    );
    await this.eachOrder(
      { order: { refunds: { some: { state: 'completed', updated_at: { gte: ago(REFUNDS_SINCE_MS) } } } } },
      (tx, order) => releaseReturnedLoyaltyRewardInTx(tx, order.id),
    );
    await this.settleDebts(ago(DEBTS_SINCE_MS), now);
  }

  private async eachOrder(
    where: Prisma.loyalty_rewardsWhereInput,
    work: (tx: LoyaltyTx, order: { id: number; coupon_id: number | null }) => Promise<unknown>,
  ): Promise<void> {
    const held = { status: { in: ['reserved', 'used'] }, ...where } satisfies Prisma.loyalty_rewardsWhereInput;
    const rows = await this.prisma.loyalty_rewards.findMany({
      where: held,
      select: { id: true, order_id: true },
      orderBy: { updated_at: 'asc' },
      take: BATCH,
    });
    for (const { id, order_id } of rows) {
      await this.guard(id, () =>
        this.prisma.$transaction(async (tx: LoyaltyTx) => {
          // Pudo cambiar desde la lectura (reactivarse, quitarle el cupón): se mira otra
          // vez con la orden bloqueada.
          await tx.$queryRaw`SELECT id FROM orders WHERE id = ${order_id} FOR UPDATE`;
          const now = await tx.loyalty_rewards.findFirst({
            where: { AND: [{ id, order_id }, held] },
            select: { order: { select: { id: true, coupon_id: true } } },
          });
          if (now?.order) await work(tx, now.order);
        }),
      );
    }
  }

  /**
   * Un premio que volvió a una tarjeta que debe sellos: la compra que lo ganó se anuló
   * mientras estaba en uso. Al volver a medirla, el libro lo anula.
   */
  private async settleDebts(since: Date, now: Date): Promise<void> {
    const rows = await this.prisma.loyalty_rewards.findMany({
      where: {
        status: 'available',
        source: 'cycle',
        earned_source_id: { not: null },
        updated_at: { gte: since },
        account: { stamps_balance: { lt: 0 } },
      },
      select: { id: true, earned_source_type: true, earned_source_id: true },
      orderBy: { id: 'asc' },
      take: BATCH,
    });
    for (const { id, earned_source_type, earned_source_id } of rows) {
      const type = earned_source_type === 'layaway' ? 'layaway' : 'order';
      await this.guard(id, () => this.ledger.evaluate({ type, id: earned_source_id! }, now));
    }
  }

  /** La falla de un premio no deja sin revisar a los demás. */
  private async guard(reward_id: number, work: () => Promise<unknown>): Promise<void> {
    try {
      await work();
    } catch (error) {
      this.logger.error(`Premio ${reward_id}: ${(error as Error).message}`);
    }
  }
}
