import { RequestContextService } from '@common/context/request-context.service';
import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { loyalty_rewards as Reward, Prisma } from '@prisma/client';
import { WalletBalanceService } from '../../wallet/services/wallet-balance.service';

type Tx = Prisma.TransactionClient;

/** Así quedan los movimientos en la billetera: `reference_id` es el premio. */
export const LOYALTY_WALLET_REFERENCE = 'loyalty_reward';

export const LOYALTY_CREDIT_GRANTED = 'loyalty.credit_granted';
export const LOYALTY_CREDIT_REVERTED = 'loyalty.credit_reverted';

/** Lo que Contabilidad asienta. Se avisa cuando la transacción ya se guardó. */
export interface LoyaltyCreditEvent {
  name: typeof LOYALTY_CREDIT_GRANTED | typeof LOYALTY_CREDIT_REVERTED;
  payload: {
    reward_id: number;
    organization_id: number;
    store_id: number;
    amount: number;
    occurred_at: Date;
  };
}

/**
 * QUI-1492 — el premio en saldo a favor: entra en la billetera del cliente en la
 * sede donde lo ganó y sale si se devuelve la compra.
 *
 * Nunca emite `wallet.credited`: ese aviso registra una entrada de dinero en caja.
 * Orden de los bloqueos: tarjeta (la tiene el llamador) → premio → saldo.
 */
@Injectable()
export class LoyaltyCreditService {
  private readonly logger = new Logger(LoyaltyCreditService.name);

  constructor(
    private readonly wallets: WalletBalanceService,
    private readonly events: EventEmitter2,
  ) {}

  /** Entra una sola vez: el premio deja de estar disponible. `null`: no se pudo o ya entró. */
  async grantInTx(tx: Tx, reward: Reward, customer_id: number, now: Date): Promise<LoyaltyCreditEvent | null> {
    const amount = Number(reward.reward_value ?? 0);
    if (reward.reward_type !== 'store_credit' || !(amount > 0)) return null;
    const { count } = await tx.loyalty_rewards.updateMany({
      where: { id: reward.id, status: 'available' },
      data: { status: 'credited', used_at: now, used_store_id: reward.earned_store_id },
    });
    if (count === 0) return null;

    const store_id_customer_id = { store_id: reward.earned_store_id, customer_id };
    // Sin error si otra caja la crea a la vez: un error dañaría la transacción.
    await tx.wallets.createMany({
      data: { ...store_id_customer_id, organization_id: reward.organization_id },
      skipDuplicates: true,
    });
    const wallet = await tx.wallets.findUniqueOrThrow({ where: { store_id_customer_id } });
    if (!wallet.is_active) {
      // La compra conserva sus sellos; el premio entra cuando la billetera vuelva a servir.
      await tx.loyalty_rewards.update({
        where: { id: reward.id },
        data: { status: 'available', used_at: null, used_store_id: null },
      });
      this.logger.warn(`Premio ${reward.id}: la billetera ${wallet.id} está inactiva; queda pendiente`);
      return null;
    }
    const { transaction } = await this.wallets.creditInTransaction(tx, wallet.id, amount, {
      reference_type: LOYALTY_WALLET_REFERENCE,
      reference_id: reward.id,
      description: 'Premio de la tarjeta de sellos',
    });
    await tx.loyalty_rewards.update({
      where: { id: reward.id },
      data: { wallet_transaction_id: transaction.id },
    });
    return this.event(LOYALTY_CREDIT_GRANTED, reward, amount, now);
  }

  /**
   * Retira el premio si el cliente todavía lo tiene disponible, sin contar lo retenido, y
   * lo deja anulado. `null`: ya lo gastó. Queda usado, para que una recarga suya no se
   * tome después por este premio.
   */
  async withdrawInTx(tx: Tx, reward: Reward, now: Date): Promise<LoyaltyCreditEvent | null> {
    const amount = Number(reward.reward_value ?? 0);
    const granted = await tx.wallet_transactions.findUniqueOrThrow({
      where: { id: reward.wallet_transaction_id! },
      select: { wallet_id: true },
    });
    await tx.$queryRaw`SELECT id FROM wallets WHERE id = ${granted.wallet_id} FOR UPDATE`;
    const wallet = await tx.wallets.findUniqueOrThrow({ where: { id: granted.wallet_id } });
    const enough = wallet.is_active && wallet.balance.minus(wallet.held_balance).gte(amount);
    await tx.loyalty_rewards.update({
      where: { id: reward.id },
      data: { status: enough ? 'voided' : 'used' },
    });
    if (!enough) return null;
    await this.wallets.debitInTransaction(tx, wallet.id, amount, {
      reference_type: LOYALTY_WALLET_REFERENCE,
      reference_id: reward.id,
      description: 'Se retiró el premio: la compra se devolvió',
    });
    return this.event(LOYALTY_CREDIT_REVERTED, reward, amount, now);
  }

  /**
   * Después de guardar, y en orden: el retiro se asienta en el libro donde entró el premio.
   * Los sellos se miden en segundo plano, sin petición: Contabilidad necesita la tienda.
   */
  async announce(events: readonly LoyaltyCreditEvent[]): Promise<void> {
    for (const { name, payload } of events) {
      try {
        await RequestContextService.runIsolated(
          {
            organization_id: payload.organization_id,
            store_id: payload.store_id,
            is_super_admin: false,
            is_owner: false,
          },
          () => this.events.emitAsync(name, payload),
        );
      } catch (error) {
        this.logger.error(`Premio ${payload.reward_id}: falló ${name}: ${(error as Error).message}`);
      }
    }
  }

  private event(
    name: LoyaltyCreditEvent['name'],
    { id, organization_id, earned_store_id }: Reward,
    amount: number,
    occurred_at: Date,
  ): LoyaltyCreditEvent {
    return {
      name,
      payload: { reward_id: id, organization_id, store_id: earned_store_id, amount, occurred_at },
    };
  }
}
