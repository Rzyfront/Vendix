import { Injectable, type OnModuleInit } from '@nestjs/common';
import { type coupons, Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { resolveTimezoneCascade } from '@common/utils/store-timezone.util';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import type { AdvertisingSendWindow } from '../../../../messaging/advertising-window';
import type { MessagingErrorCode, SendResult } from '../../../../messaging/interfaces/messaging.interface';
import {
  type LoyaltyBenefitInput,
  type LoyaltyBenefitKind,
  type LoyaltyCardChannel,
  LoyaltyCardChannelRegistry,
  type LoyaltyCardDelivery,
  type LoyaltyOverLimit,
  type LoyaltyPrizeCost,
} from '../../../../messaging/queue/loyalty-card-channel.registry';
import { evaluateContactWindow } from '../../accounts-receivable/utils/ley-2300-contact-policy.util';
import { type CampaignBenefitOutcome, LoyaltyLedgerService } from '../ledger/loyalty-ledger.service';
import { LoyaltyNoticePlanner } from '../notices/loyalty-notice-planner.service';
import { frequencyTurn } from '../notices/notice-rules';
import { priorContacts } from '../notices/prior-contacts';
import { LoyaltyCatalogService, storeCurrency } from '../programs/loyalty-catalog.service';
import { rulesOf } from '../programs/loyalty-programs.service';
import { isLoyaltyAvailable, isLoyaltyOpen, LoyaltySettingsService } from '../settings/loyalty-settings.service';
import { DOUBLE_STAMP_MULTIPLIER, prizeTotal, windowProblem } from './campaign-benefit.rules';

type Tx = Prisma.TransactionClient;

const NO_PROGRAM = 'Tu tienda no tiene una tarjeta de fidelidad en marcha. Actívala en Fidelidad.';

const REFUSED: Record<
  Exclude<CampaignBenefitOutcome, 'granted' | 'already'>,
  { code: MessagingErrorCode; message: string }
> = {
  card_closed: { code: 'CARD_CLOSED', message: 'La tarjeta ya no está activa' },
  program_off: { code: 'BENEFIT_ENDED', message: 'La tarjeta de fidelidad está en pausa o terminó' },
  not_eligible: { code: 'CARD_NOT_ELIGIBLE', message: 'La tarjeta debe sellos o ya entregó su premio' },
};

/** QUI-1492 §11.4 — lo que Campañas necesita de la tarjeta: a quién, cuánto cuesta y entregarlo. */
@Injectable()
export class LoyaltyCampaignChannel implements LoyaltyCardChannel, OnModuleInit {
  /** Para las pruebas. */
  clock = (): Date => new Date();

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly settings: LoyaltySettingsService,
    private readonly ledger: LoyaltyLedgerService,
    private readonly planner: LoyaltyNoticePlanner,
    private readonly catalog: LoyaltyCatalogService,
    private readonly registry: LoyaltyCardChannelRegistry,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  private get db(): Tx {
    return this.prisma.withoutScope() as unknown as Tx;
  }

  async available(store_id: number): Promise<boolean> {
    return isLoyaltyAvailable(await this.settings.switches(store_id));
  }

  async program(store_id: number, now: Date): Promise<number | null> {
    if (!isLoyaltyOpen(await this.settings.switches(store_id))) return null;
    const program = await this.db.loyalty_programs.findFirst({
      where: {
        status: 'active',
        OR: [{ ends_at: null }, { ends_at: { gt: now } }],
        stores: { some: { store_id, active: true } },
      },
      orderBy: { id: 'desc' },
      select: { id: true },
    });
    return program?.id ?? null;
  }

  async problem(store_id: number, benefit: LoyaltyBenefitInput, now: Date): Promise<string | null> {
    if (!(await this.program(store_id, now))) {
      return NO_PROGRAM;
    }
    if (benefit.kind !== 'coupon') return windowProblem(benefit, now);
    const coupon = await this.coupon(store_id, benefit.coupon_id);
    if (!coupon) return 'Escoge un cupón de esta tienda.';
    if (!coupon.is_active) return 'Ese cupón está desactivado. Escoge otro.';
    if (coupon.valid_until <= now) return 'Ese cupón ya venció. Escoge otro.';
    if (coupon.max_uses != null && coupon.current_uses >= coupon.max_uses) {
      return 'Ese cupón ya se usó todas las veces que permite. Escoge otro.';
    }
    return null;
  }

  async accounts(
    program_id: number,
    customer_ids: number[],
    kind: LoyaltyBenefitKind,
  ): Promise<Map<number, number>> {
    if (!customer_ids.length) return new Map();
    const rows = await this.db.loyalty_accounts.findMany({
      where: {
        program_id,
        status: 'active',
        customer_id: { in: customer_ids },
        // Adelantar exige no deber sellos ni haber recibido ya el único premio del programa.
        ...(kind === 'early_reward' && {
          stamps_balance: { gte: 0 },
          rewards: {
            none: { source: 'cycle', status: { not: 'voided' }, program_version: { on_complete: 'stop' } },
          },
        }),
      },
      select: { id: true, customer_id: true },
    });
    return new Map(rows.map((row) => [row.customer_id, row.id]));
  }

  async prizeCost(
    store_id: number,
    { kind, coupon_id }: LoyaltyBenefitInput,
    account_ids: number[],
    now: Date,
  ): Promise<LoyaltyPrizeCost> {
    if (kind === 'coupon') {
      const coupon = await this.coupon(store_id, coupon_id);
      const left = coupon?.max_uses == null ? Infinity : Math.max(0, coupon.max_uses - coupon.current_uses);
      const cost = await this.couponsCost(store_id, coupon, Math.min(left, account_ids.length), now);
      return left < account_ids.length ? { ...cost, uses_left: left } : cost;
    }
    // La tarjeta empezada conserva el premio que se le prometió, aunque el programa haya cambiado.
    const cards = await this.db.loyalty_accounts.groupBy({
      by: ['cycle_version_id'],
      where: { id: { in: account_ids } },
      _count: { _all: true },
    });
    return this.rewardsCost(
      store_id, kind, new Map(cards.map((row) => [row.cycle_version_id, row._count._all])), now,
    );
  }

  async givenCost(store_id: number, campaign_id: number, now: Date): Promise<LoyaltyPrizeCost | null> {
    const benefit = await this.db.loyalty_benefits.findFirst({
      where: { campaign_id, store_id },
      select: { id: true, kind: true, coupon_id: true, _count: { select: { accounts: true } } },
    });
    if (!benefit?._count.accounts) return null;
    if (benefit.kind === 'coupon') {
      const coupon = await this.coupon(store_id, benefit.coupon_id);
      return this.couponsCost(store_id, coupon, Math.min(coupon?.max_uses ?? Infinity, benefit._count.accounts), now);
    }
    if (benefit.kind === 'early_reward') {
      // Al entregarlo la tarjeta empezó otra: lo prometido quedó en el premio.
      const rewards = await this.db.loyalty_rewards.groupBy({
        by: ['program_version_id'],
        where: { benefit_id: benefit.id },
        _count: { _all: true },
      });
      return this.rewardsCost(
        store_id, 'early_reward', new Map(rewards.map((row) => [row.program_version_id, row._count._all])), now,
      );
    }
    const cards = await this.db.loyalty_accounts.groupBy({
      by: ['cycle_version_id'],
      where: { benefits: { some: { benefit_id: benefit.id } } },
      _count: { _all: true },
    });
    return this.rewardsCost(
      store_id, 'double_stamp', new Map(cards.map((row) => [row.cycle_version_id, row._count._all])), now,
    );
  }

  /** Cuánto cuestan los premios de estas tarjetas, contadas por la versión que se les prometió. */
  private async rewardsCost(
    store_id: number,
    kind: Exclude<LoyaltyBenefitKind, 'coupon'>,
    cards: Map<number, number>,
    now: Date,
  ): Promise<LoyaltyPrizeCost> {
    const currency = await storeCurrency(this.db, store_id);
    const versions = await this.db.loyalty_program_versions.findMany({
      where: { id: { in: [...cards.keys()] } },
      include: { items: true, store_items: true, program: { select: { owner_store_id: true } } },
    });
    let amount = 0;
    const bases = new Set<LoyaltyPrizeCost['basis']>();
    for (const version of versions) {
      const rules = rulesOf(version);
      // Cada sede entrega su producto equivalente: cuesta lo que le cuesta a ella.
      const own = version.store_items.find((item) => item.store_id === store_id && item.role === 'reward');
      const estimate = own
        ? await this.catalog.estimate(
            store_id,
            { ...rules, reward_product_id: own.product_id, reward_variant_id: own.variant_id },
            now,
          )
        : await this.catalog.estimate(version.program.owner_store_id, rules, now);
      const cost = prizeTotal(kind, estimate?.reward_cost ?? null, cards.get(version.id) ?? 0, rules.stamps_required);
      if (!estimate || cost == null) return { amount: null, currency, basis: 'cost' };
      amount += cost;
      bases.add(estimate.cost_basis);
    }
    // Si se mezclan, se dice el menos exacto.
    return { amount, currency, basis: (['price', 'cost', 'value'] as const).find((basis) => bases.has(basis)) ?? 'cost' };
  }

  async save(
    db: Tx,
    campaign: { id: number; store_id: number; user_id: number | null; message: string | null },
    benefit: LoyaltyBenefitInput | null,
  ): Promise<void> {
    if (!benefit) {
      await db.loyalty_benefits.deleteMany({
        where: { campaign_id: campaign.id, store_id: campaign.store_id, accounts: { none: {} } },
      });
      return;
    }
    const program_id = await this.program(campaign.store_id, this.clock());
    if (!program_id) throw new VendixHttpException(ErrorCodes.CRM_CAMPAIGN_004, NO_PROGRAM);
    const coupon = benefit.kind === 'coupon' ? await this.coupon(campaign.store_id, benefit.coupon_id) : null;
    const data = {
      program_id,
      kind: benefit.kind,
      multiplier: benefit.kind === 'double_stamp' ? DOUBLE_STAMP_MULTIPLIER : 1,
      coupon_id: coupon?.id ?? null,
      message: campaign.message,
      starts_at: benefit.starts_at,
      ends_at: benefit.kind === 'coupon' ? (coupon?.valid_until ?? null) : benefit.kind === 'double_stamp' ? benefit.ends_at : null,
    };
    await db.loyalty_benefits.upsert({
      where: { campaign_id: campaign.id },
      create: { ...data, campaign_id: campaign.id, store_id: campaign.store_id, created_by: campaign.user_id },
      update: data,
    });
  }

  async overLimit(store_id: number, customer_ids: number[], channel: string, now: Date): Promise<LoyaltyOverLimit> {
    const store = await this.store(store_id);
    const per_week = store.store_loyalty_settings?.notices_per_week ?? 0;
    if (per_week <= 0) return { customers: new Set(customer_ids), notices_off: true };
    const prior = await priorContacts(this.db, {
      organization_id: store.organization_id,
      customer_ids,
      now,
    });
    const customers = new Set(
      customer_ids.filter(
        (id) =>
          !frequencyTurn({
            kind: 'benefit',
            created_at: now,
            ends_at: null,
            timezone: timezoneOf(store),
            now,
            channel,
            per_week,
            prior: prior.get(id) ?? [],
          }).go,
      ),
    );
    return { customers, notices_off: false };
  }

  async soundsAt(store_id: number, at: Date): Promise<AdvertisingSendWindow> {
    const { allowed, reason, next_allowed_at } = evaluateContactWindow(at, timezoneOf(await this.store(store_id)));
    return { allowed, reason, send_at: next_allowed_at };
  }

  async deliver({ campaign_id, store_id, account_id }: LoyaltyCardDelivery): Promise<SendResult> {
    const now = this.clock();
    if (!isLoyaltyOpen(await this.settings.switches(store_id))) {
      return refused('LOYALTY_OFF', 'La tarjeta de fidelidad está apagada en la tienda');
    }
    const benefit = await this.db.loyalty_benefits.findFirst({
      where: { campaign_id, store_id },
      select: { id: true, starts_at: true, ends_at: true },
    });
    if (!benefit || (benefit.ends_at && benefit.ends_at <= now)) {
      return refused('BENEFIT_ENDED', 'El beneficio terminó antes de entregarse');
    }
    const outcome = await this.ledger.grantCampaignBenefit(benefit.id, account_id, now);
    if (outcome !== 'granted' && outcome !== 'already') {
      const { code, message } = REFUSED[outcome];
      return refused(code, message);
    }
    // El beneficio ya es suyo aunque el aviso no suene: se anota aparte y sale en su horario.
    await this.planner.reopenBenefit(benefit.id, account_id, now);
    await this.planner.announceBenefit(
      benefit.id,
      benefit.starts_at > now ? benefit.starts_at : null,
      now,
      account_id,
    );
    return { status: 'sent', provider: 'loyalty_card', retryable: false, cost_amount: 0 };
  }

  private coupon(store_id: number, id: number | null) {
    if (!id) return Promise.resolve(null);
    // Un premio de fidelidad también es un cupón, pero de una sola persona.
    return this.db.coupons.findFirst({ where: { id, store_id, loyalty_reward_id: null } });
  }

  private async couponsCost(
    store_id: number,
    coupon: coupons | null,
    uses: number,
    now: Date,
  ): Promise<LoyaltyPrizeCost> {
    const [currency, each] = await Promise.all([
      storeCurrency(this.db, store_id),
      coupon ? this.couponCost(store_id, coupon, now) : null,
    ]);
    return { amount: prizeTotal('coupon', each, uses, 1), currency, basis: 'value' };
  }

  private async couponCost(store_id: number, coupon: coupons, now: Date): Promise<number | null> {
    const value = Number(coupon.discount_value);
    if (coupon.discount_type === 'FIXED_AMOUNT') return value;
    const sale = await this.catalog.averageSale(store_id, Number(coupon.min_purchase_amount ?? 0), now);
    if (sale == null) return null;
    const discount = (sale * value) / 100;
    return coupon.max_discount_amount == null ? discount : Math.min(discount, Number(coupon.max_discount_amount));
  }

  private store(store_id: number) {
    return this.db.stores.findUniqueOrThrow({
      where: { id: store_id },
      select: {
        organization_id: true,
        timezone: true,
        store_settings: { select: { settings: true } },
        store_loyalty_settings: { select: { notices_per_week: true } },
      },
    });
  }
}

function timezoneOf(store: { timezone: string | null; store_settings: { settings: unknown } | null }): string {
  const settings = store.store_settings?.settings as { general?: { timezone?: string } } | null | undefined;
  return resolveTimezoneCascade(store.timezone, settings?.general?.timezone);
}

const refused = (error_code: MessagingErrorCode, error_message: string): SendResult => ({
  status: 'failed',
  provider: 'loyalty_card',
  error_code,
  error_message,
  retryable: false,
});
