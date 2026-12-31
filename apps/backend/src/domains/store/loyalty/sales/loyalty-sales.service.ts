import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import type { LoyaltyPreviewDto } from '../dto/loyalty-sales.dto';
import { LoyaltyLedgerService } from '../ledger/loyalty-ledger.service';
import { type LoyaltySale, readLoyaltySale } from '../ledger/sale-facts.reader';
import { keepsRewards } from '../programs/program-stores';
import { rewardDiscountByLine } from '../rewards/loyalty-reward.rules';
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

const RULES = {
  stamps_required: true,
  min_purchase: true,
  amount_per_stamp: true,
  reward_type: true,
  reward_value: true,
  reward_max_discount: true,
  reward_product: { select: { name: true } },
  reward_variant: { select: { name: true } },
} as const;

export interface CardProgress {
  id: number;
  stamps_balance: number;
  stamps_required: number;
  /** Lo que gana al completarla. */
  next_reward: Pick<Reward, 'reward_type' | 'reward_value' | 'max_discount' | 'product_name'>;
}

/** Con qué se explica por qué la venta no dio sello. */
export interface ReasonFacts {
  min_purchase: number;
  amount_per_stamp: number | null;
  /** La compra anterior que sí sumó. */
  last_stamp_at: Date | null;
}
type Reward = Prisma.loyalty_rewardsGetPayload<{ select: typeof REWARD }>;

export interface LoyaltyOrderResult {
  /** `pending`: falta pagarla o todavía se está calculando. */
  status: 'pending' | 'done';
  /** Solo si tiene tarjeta vale la pena esperar el resultado para el tiquete. */
  has_card: boolean;
  stamps: number;
  reason: LoyaltyReason | null;
  reason_facts: ReasonFacts | null;
  card: CardProgress | null;
  /** Los premios que se ganaron con esta venta. */
  rewards: Reward[];
}

export interface LoyaltyPreviewResult {
  stamps: number;
  reason: LoyaltyReason | null;
  reason_facts: ReasonFacts | null;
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
      select: { account_id: true, desired_stamps: true, reason_code: true, paid_at: true, version: true },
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
      reason_facts:
        done && evaluation.reason_code
          ? await this.reasonFacts(account_id, evaluation.paid_at ?? new Date(), evaluation.version)
          : null,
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
      reason_facts: reason ? await this.reasonFacts(account_id, new Date()) : null,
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
      select: { id: true, stamps_balance: true, cycle_version: { select: RULES } },
    });
    return {
      id,
      stamps_balance,
      stamps_required: cycle_version.stamps_required,
      next_reward: {
        reward_type: cycle_version.reward_type,
        reward_value: cycle_version.reward_value,
        max_discount: cycle_version.reward_max_discount,
        product_name:
          [cycle_version.reward_product?.name, cycle_version.reward_variant?.name].filter(Boolean).join(' · ') ||
          null,
      },
    };
  }

  /** `version`: las reglas con que se midió; sin ella, las de la tarjeta de hoy. */
  private async reasonFacts(account_id: number | null, before: Date, version = 0): Promise<ReasonFacts | null> {
    if (account_id == null) return null;
    const { program_id, cycle_version } = await this.prisma.loyalty_accounts.findUniqueOrThrow({
      where: { id: account_id },
      select: { program_id: true, cycle_version: { select: RULES } },
    });
    const [measured, last] = await Promise.all([
      version > 0
        ? this.prisma.loyalty_program_versions.findUnique({
            where: { program_id_version: { program_id, version } },
            select: RULES,
          })
        : null,
      this.prisma.loyalty_evaluations.findFirst({
        where: { account_id, desired_stamps: { gt: 0 }, paid_at: { lt: before } },
        orderBy: { paid_at: 'desc' },
        select: { paid_at: true },
      }),
    ]);
    const { min_purchase, amount_per_stamp } = measured ?? cycle_version;
    return {
      min_purchase: Number(min_purchase),
      amount_per_stamp: amount_per_stamp == null ? null : Number(amount_per_stamp),
      last_stamp_at: last?.paid_at ?? null,
    };
  }

  /** El premio puesto sale de su producto; los demás descuentos se reparten por valor. */
  private async lines(store_id: number, { items, discounts = 0, coupon_code }: LoyaltyPreviewDto) {
    const ids = items.flatMap((item) => item.product_id ?? []);
    const [products, reward] = await Promise.all([
      this.prisma.products.findMany({
        where: { id: { in: ids }, store_id },
        select: { id: true, product_categories: { select: { category_id: true } } },
      }),
      coupon_code
        ? this.prisma.coupons.findFirst({
            where: { store_id, code: coupon_code, loyalty_reward_id: { not: null } },
            select: {
              discount_value: true,
              coupon_products: { select: { product_id: true } },
              loyalty_reward: {
                select: {
                  variant_id: true,
                  // El equivalente de esta sede manda sobre el producto que se ganó.
                  program_version: {
                    select: {
                      store_items: { where: { store_id, role: 'reward' }, select: { variant_id: true } },
                    },
                  },
                },
              },
            },
          })
        : null,
    ]);
    let left = Math.min(discounts, items.reduce((sum, item) => sum + item.total, 0));
    const product_id = reward?.coupon_products[0]?.product_id;
    // La misma regla que descuenta el premio elige aquí su línea.
    const gifts =
      product_id == null
        ? []
        : rewardDiscountByLine(
            items.map((item) => ({
              product_id: item.product_id,
              variant_id: item.variant_id ?? null,
              quantity: item.quantity,
              line_total: item.total,
            })),
            {
              product_id,
              variant_id: (reward!.loyalty_reward!.program_version.store_items[0] ?? reward!.loyalty_reward!).variant_id,
              final_price: Number(reward!.discount_value),
            },
            1,
          );
    const free = gifts.findIndex((value) => value > 0);
    const free_amount = free < 0 ? 0 : Math.min(left, gifts[free]);
    left -= free_amount;
    const totals = items.map((item, i) => cents(item.total - (i === free ? free_amount : 0)));
    let rest = totals.reduce((sum, total) => sum + total, 0);
    return items.map((item, i) => {
      // El último centavo va en la última línea.
      const share = rest > 0 ? cents((left * totals[i]) / rest) : 0;
      left -= share;
      rest -= totals[i];
      const product = products.find((row) => row.id === item.product_id);
      return {
        product_id: product?.id ?? null,
        variant_id: item.variant_id ?? null,
        category_ids: (product?.product_categories ?? []).map((row) => row.category_id),
        quantity: item.quantity,
        net_amount: cents(totals[i] - share),
        refunded_quantity: 0,
        refunded_amount: 0,
        reward_units: i === free ? 1 : 0,
      };
    });
  }
}

const cents = (value: number): number => Math.round(value * 100) / 100;
