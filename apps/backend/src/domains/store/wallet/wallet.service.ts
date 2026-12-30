import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../common/context/request-context.service';
import {
  localInstantFilter,
  resolveStoreTimezoneOrDefault,
} from '../../../common/utils/store-timezone.util';
import { WalletBalanceService } from './services/wallet-balance.service';
import { WalletQueryDto } from './dto/wallet-query.dto';
import { TopUpWalletDto } from './dto/top-up-wallet.dto';
import { AdjustWalletDto, AdjustmentType } from './dto/adjust-wallet.dto';
import { MovementsService } from '../cash-registers/movements/movements.service';
import { SessionsService } from '../cash-registers/sessions/sessions.service';

@Injectable()
export class WalletService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly walletBalance: WalletBalanceService,
    private readonly eventEmitter: EventEmitter2,
    private readonly movements: MovementsService,
    private readonly sessions: SessionsService,
  ) {}

  /**
   * Get or create a wallet for a customer.
   * If the customer doesn't have a wallet yet, one is created with zero balance.
   *
   * Concurrency: the customer profile loads balance and history in parallel, so
   * two requests can both miss the wallet and race to create it. The loser hits
   * the (store_id, customer_id) unique constraint (P2002); in that case the
   * wallet already exists, so we return the winner's row instead of failing.
   */
  async getOrCreateWallet(customerId: number) {
    const existing = await this.prisma.wallets.findFirst({
      where: { customer_id: customerId },
    });

    if (existing) return existing;

    const context = RequestContextService.getContext();

    try {
      return await this.prisma.wallets.create({
        data: {
          customer_id: customerId,
          organization_id: context?.organization_id!,
          balance: 0,
          held_balance: 0,
          is_active: true,
        },
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const winner = await this.prisma.wallets.findFirst({
          where: { customer_id: customerId },
        });
        if (winner) return winner;
      }
      throw error;
    }
  }

  /**
   * Get the balance summary for a customer's wallet.
   */
  async getBalance(customerId: number) {
    const wallet = await this.getOrCreateWallet(customerId);
    const balance = Number(wallet.balance);
    const held_balance = Number(wallet.held_balance);

    return {
      wallet_id: wallet.id,
      balance,
      held_balance,
      available: balance - held_balance,
    };
  }

  /**
   * Get paginated transaction history for a customer's wallet.
   */
  async getHistory(customerId: number, query: WalletQueryDto) {
    const wallet = await this.getOrCreateWallet(customerId);
    const { page = 1, limit = 20, type, date_from, date_to } = query;
    const skip = (page - 1) * limit;

    const where: any = { wallet_id: wallet.id };

    if (type) {
      where.type = type;
    }

    if (date_from || date_to) {
      const tz = await resolveStoreTimezoneOrDefault(
        this.prisma,
        RequestContextService.getContext()?.store_id,
      );
      where.created_at = localInstantFilter(date_from, date_to, tz);
    }

    const [data, total] = await Promise.all([
      this.prisma.wallet_transactions.findMany({
        where,
        skip,
        take: limit,
        orderBy: { created_at: 'desc' },
      }),
      this.prisma.wallet_transactions.count({ where }),
    ]);

    return {
      data,
      meta: {
        total,
        page,
        limit,
        total_pages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Top up a customer's wallet (add funds).
   *
   * QUI-893 — a top-up is money the staff member receives: with the cash
   * register enabled it requires their own open session (checked before the
   * transaction) and leaves a movement in it, in the same transaction as the
   * credit. Cash counts toward the drawer (`cash_in`); any other method is an
   * informational row with its real method (`include_non_cash`).
   */
  async topUp(customerId: number, dto: TopUpWalletDto, userId: number) {
    await this.sessions.assertSessionForSales(userId);

    const wallet = await this.getOrCreateWallet(customerId);
    const store_id = RequestContextService.getContext()?.store_id;

    const result = await this.prisma.$transaction(async (tx) => {
      const credited = await this.walletBalance.creditInTransaction(
        tx,
        wallet.id,
        dto.amount,
        {
          reference_type: 'topup',
          description:
            dto.description ||
            `Top-up via ${dto.payment_method || 'manual'}${dto.reference ? ` (ref: ${dto.reference})` : ''}`,
          // QUI-1499: con el medio, Pagos sabe qué recargas verificar en el banco.
          ...(dto.payment_method && {
            metadata: {
              payment_method: dto.payment_method,
              ...(dto.reference && { reference: dto.reference }),
            },
          }),
          created_by: userId,
        },
      );

      if (store_id) {
        await this.movements.recordModuleCashMovement(tx, {
          store_id,
          user_id: userId,
          direction: 'in',
          amount: dto.amount,
          payment_method: dto.payment_method,
          source_type: 'wallet_topup',
          source_id: credited.transaction.id,
          reference: `Recarga billetera #${wallet.id}`,
          notes: dto.reference || undefined,
          include_non_cash: true,
        });
      }

      return credited;
    });

    this.eventEmitter.emit('wallet.credited', {
      wallet_id: wallet.id,
      wallet_transaction_id: result.transaction.id,
      store_id: wallet.store_id,
      organization_id: wallet.organization_id,
      amount: dto.amount,
      reference_type: 'topup',
      payment_method: dto.payment_method,
      user_id: userId,
    });

    return result;
  }

  /**
   * CP-REFUND-FLOW-REDESIGN paso 4 — acredita un refund en la wallet del
   * cliente. La fila de `wallet_balance` (`reference_type='refund'`,
   * `reference_id=refund_id`) es la pista de auditoría durable.
   *
   * NO emite `wallet.credited` a propósito (corrección del orquestador):
   * `onWalletCredited` postea con mapping de RECARGA (DR Caja/Banco), lo cual
   * es incorrecto para un refund (no entra caja). El carril
   * `refund.completed.store_credit` (2805/2335) ya cubre la contabilidad.
   * Re-habilitar la emisión solo cuando el listener discrimine
   * `reference_type='refund'` con mapping contable aprobado.
   *
   * QUI-1397 — con `tx`, el abono se confirma o se deshace junto con el reembolso.
   */
  async creditForRefund(
    customerId: number,
    amount: number,
    params: { refund_id: number; order_id: number; user_id?: number },
    tx?: Prisma.TransactionClient,
  ) {
    const wallet = await this.getOrCreateWallet(customerId);

    const credit = {
      reference_type: 'refund',
      reference_id: params.refund_id,
      description: `Refund #${params.refund_id} for order #${params.order_id}`,
      created_by: params.user_id,
    };
    const result = tx
      ? await this.walletBalance.creditInTransaction(tx, wallet.id, amount, credit)
      : await this.walletBalance.credit(wallet.id, amount, credit);

    return { ...result, wallet_id: wallet.id };
  }

  /**
   * QUI-893 B2 — credit a customer's wallet inside the caller's transaction,
   * so the credit commits or rolls back with the operation that owes it (a
   * layaway cancelled with a wallet refund). Like `creditForRefund`, it does
   * NOT emit `wallet.credited`: that listener books a top-up (DR cash/bank),
   * and here no money comes in — the caller's own entry covers accounting.
   */
  async creditInTransaction(
    tx: Prisma.TransactionClient,
    customerId: number,
    amount: number,
    params: {
      reference_type: string;
      reference_id: number;
      description: string;
      created_by?: number;
    },
  ) {
    const wallet = await this.getOrCreateWallet(customerId);
    const result = await this.walletBalance.creditInTransaction(
      tx,
      wallet.id,
      amount,
      params,
    );
    return { ...result, wallet_id: wallet.id };
  }

  /**
   * Admin adjustment: credit or debit a customer's wallet.
   */
  async adjust(customerId: number, dto: AdjustWalletDto, userId: number) {
    const wallet = await this.getOrCreateWallet(customerId);

    const params = {
      reference_type: 'adjustment',
      description: `Admin adjustment: ${dto.reason}${dto.reference ? ` (ref: ${dto.reference})` : ''}`,
      created_by: userId,
    };

    const result =
      dto.type === AdjustmentType.CREDIT
        ? await this.walletBalance.credit(wallet.id, dto.amount, params)
        : await this.walletBalance.debit(wallet.id, dto.amount, params);

    this.eventEmitter.emit(
      dto.type === AdjustmentType.CREDIT ? 'wallet.credited' : 'wallet.debited',
      {
        wallet_id: wallet.id,
        wallet_transaction_id: result.transaction.id,
        store_id: wallet.store_id,
        organization_id: wallet.organization_id,
        amount: dto.amount,
        reference_type: 'adjustment',
        user_id: userId,
      },
    );

    return result;
  }

  /**
   * List all wallets with balances (admin view).
   */
  async findAll(query: WalletQueryDto) {
    const { page = 1, limit = 20 } = query;
    const skip = (page - 1) * limit;

    const [data, total] = await Promise.all([
      this.prisma.wallets.findMany({
        skip,
        take: limit,
        include: {
          customer: {
            select: {
              id: true,
              first_name: true,
              last_name: true,
              email: true,
              phone: true,
            },
          },
        },
        orderBy: { created_at: 'desc' },
      }),
      this.prisma.wallets.count(),
    ]);

    return {
      data: data.map((w) => ({
        ...w,
        balance: Number(w.balance),
        held_balance: Number(w.held_balance),
        available: Number(w.balance) - Number(w.held_balance),
      })),
      meta: {
        total,
        page,
        limit,
        total_pages: Math.ceil(total / limit),
      },
    };
  }
}
