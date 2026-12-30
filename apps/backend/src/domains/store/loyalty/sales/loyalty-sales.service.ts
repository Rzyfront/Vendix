import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import type { LoyaltyPreviewDto } from '../dto/loyalty-sales.dto';
import { LoyaltyLedgerService } from '../ledger/loyalty-ledger.service';
import { type LoyaltySale, readLoyaltySale } from '../ledger/sale-facts.reader';
import { keepsRewards } from '../programs/program-stores';
import type { LoyaltyReason } from '../rules/loyalty-rules.types';
import { isLoyaltyOpen, LoyaltySettingsService } from '../settings/loyalty-settings.service';

const REWARD = {
  id: true,
  reward_type: true,
  reward_value: true,
  max_discount: true,
  product_id: true,
  variant_id: true,
  product_name: true,
  expires_at: true,
} as const;

interface CardProgress {
  id: number;
  stamps_balance: number;
  stamps_required: number;
}
type Reward = Prisma.loyalty_rewardsGetPayload<{ select: typeof REWARD }>;

export interface LoyaltyOrderResult {
  /** `pending`: falta pagarla o todavía se está calculando. */
  status: 'pending' | 'done';
  /** Solo si tiene tarjeta vale la pena esperar el resultado para el tiquete. */
  has_card: boolean;
  stamps: number;
  reason: LoyaltyReason | null;
  card: CardProgress | null;
  /** Los premios que se ganaron con esta venta. */
  rewards: Reward[];
}

export interface LoyaltyPreviewResult {
  stamps: number;
  reason: LoyaltyReason | null;
  card: CardProgress | null;
  /** Los que el cliente puede usar aquí, también de una tarjeta que ya terminó. */
  rewards: Reward[];
}

/** Lo que las pantallas de venta preguntan de la tarjeta. Solo lee. */
@Injectable()
export class LoyaltySalesService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly settings: LoyaltySettingsService,
    private readonly ledger: LoyaltyLedgerService,
  ) {}

  async order(store_id: number, id: number): Promise<LoyaltyOrderResult> {
    await this.assertOpen(store_id);
    await this.assertOrder(store_id, id);
    const sale = await readLoyaltySale(this.prisma.withoutScope(), { type: 'order', id });
    if (!sale) throw new VendixHttpException(ErrorCodes.ORD_FIND_001);
    const evaluation = await this.prisma.loyalty_evaluations.findUnique({
      where: { source_type_source_id: { source_type: 'order', source_id: id } },
      select: { account_id: true, desired_stamps: true, reason_code: true, paid_at: true },
    });
    const done = evaluation != null && this.isCurrent(evaluation, sale);
    // Mientras se calcula, la tarjeta es la de quien pagó: la medida pudo ser de otro.
    const account_id =
      (done ? evaluation.account_id : null) ?? (await this.accountOf(store_id, sale.customer_id));
    return {
      status: done ? 'done' : 'pending',
      has_card: account_id != null,
      stamps: done ? evaluation.desired_stamps : 0,
      reason: done ? (evaluation.reason_code as LoyaltyReason | null) : null,
      card: await this.progress(account_id),
      rewards:
        !done || account_id == null
          ? []
          : await this.prisma.loyalty_rewards.findMany({
              where: {
                account_id,
                earned_source_type: 'order',
                earned_source_id: id,
                status: { not: 'voided' },
              },
              orderBy: { id: 'asc' },
              select: REWARD,
            }),
    };
  }

  async preview(store_id: number, dto: LoyaltyPreviewDto): Promise<LoyaltyPreviewResult> {
    await this.assertOpen(store_id);
    if (dto.order_id) await this.assertOrder(store_id, dto.order_id);
    const { stamps, reason, account_id } = await this.ledger.preview({
      store_id,
      customer_id: dto.customer_id,
      order_id: dto.order_id ?? null,
      lines: await this.lines(store_id, dto),
    });
    return {
      stamps,
      reason,
      card: await this.progress(account_id),
      rewards:
        dto.customer_id == null
          ? []
          : await this.prisma.loyalty_rewards.findMany({
              where: {
                account_id: { in: await this.accountsOf(store_id, dto.customer_id) },
                // Con la tarjeta bloqueada o eliminada la caja no lo acepta.
                account: { status: 'active' },
                status: 'available',
                OR: [{ expires_at: null }, { expires_at: { gt: new Date() } }],
              },
              orderBy: [{ expires_at: 'asc' }, { id: 'asc' }],
              select: REWARD,
            }),
    };
  }

  private async assertOpen(store_id: number): Promise<void> {
    if (!isLoyaltyOpen(await this.settings.switches(store_id))) {
      throw new VendixHttpException(ErrorCodes.LOYALTY_NOT_AVAILABLE);
    }
  }

  /** Con la tienda en la búsqueda: la orden de otra no existe para esta. */
  private async assertOrder(store_id: number, id: number): Promise<void> {
    const order = await this.prisma.orders.findFirst({
      where: { id, store_id },
      select: { id: true },
    });
    if (!order) throw new VendixHttpException(ErrorCodes.ORD_FIND_001);
  }

  /** ¿La medición ya vio cómo está hoy el pago de la venta? Si no, falta pagarla o medirla. */
  private isCurrent(
    evaluation: { desired_stamps: number; reason_code: string | null; paid_at: Date | null },
    sale: LoyaltySale,
  ): boolean {
    if (evaluation.reason_code === 'not_paid') return false;
    if (sale.void) return evaluation.desired_stamps === 0;
    return (
      evaluation.reason_code !== 'sale_void' &&
      sale.balance_due <= 0.01 &&
      (sale.paid_at == null || sale.paid_at.getTime() === evaluation.paid_at?.getTime())
    );
  }

  private async accountOf(store_id: number, customer_id: number | null): Promise<number | null> {
    if (customer_id == null) return null;
    const [account_id] = await this.accountsOf(store_id, customer_id);
    return account_id ?? null;
  }

  /** Las tarjetas del cliente con las que esta sede entrega premios: primero la de hoy. */
  private async accountsOf(store_id: number, customer_id: number): Promise<number[]> {
    const rows = await this.prisma.loyalty_program_stores.findMany({
      where: { store_id, program: { accounts: { some: { customer_id } } } },
      select: {
        active: true,
        left_at: true,
        program: {
          select: { ends_at: true, accounts: { where: { customer_id }, select: { id: true } } },
        },
      },
      orderBy: [{ active: 'desc' }, { left_at: 'desc' }],
    });
    return rows
      .filter((row) => keepsRewards(row, row.program.ends_at))
      .flatMap((row) => row.program.accounts.map(({ id }) => id));
  }

  private async progress(account_id: number | null): Promise<CardProgress | null> {
    if (account_id == null) return null;
    const { id, stamps_balance, cycle_version } = await this.prisma.loyalty_accounts.findUniqueOrThrow({
      where: { id: account_id },
      select: { id: true, stamps_balance: true, cycle_version: { select: { stamps_required: true } } },
    });
    return { id, stamps_balance, stamps_required: cycle_version.stamps_required };
  }

  /** Los descuentos de la venta se reparten por valor; el último centavo va en la última línea. */
  private async lines(store_id: number, { items, discounts = 0 }: LoyaltyPreviewDto) {
    const ids = items.flatMap((item) => item.product_id ?? []);
    const products = await this.prisma.products.findMany({
      where: { id: { in: ids }, store_id },
      select: { id: true, product_categories: { select: { category_id: true } } },
    });
    const total = items.reduce((sum, item) => sum + item.total, 0);
    let left = Math.min(discounts, total);
    let rest = total;
    return items.map((item) => {
      const share = rest > 0 ? Math.round(((left * item.total) / rest) * 100) / 100 : 0;
      left -= share;
      rest -= item.total;
      const product = products.find((row) => row.id === item.product_id);
      return {
        product_id: product?.id ?? null,
        variant_id: item.variant_id ?? null,
        category_ids: (product?.product_categories ?? []).map((row) => row.category_id),
        quantity: item.quantity,
        net_amount: Math.round((item.total - share) * 100) / 100,
        refunded_quantity: 0,
        refunded_amount: 0,
        reward_units: 0,
      };
    });
  }
}
