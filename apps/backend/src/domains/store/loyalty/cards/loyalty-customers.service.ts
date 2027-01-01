import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditResource, AuditService } from '@common/audit/audit.service';
import { escapeLike } from '@common/utils/search-text.util';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import type { LOYALTY_CARD_FILTERS } from '../dto/loyalty-program.dto';
import { type LoyaltyAdjustment, LoyaltyLedgerService } from '../ledger/loyalty-ledger.service';
import { storeCurrency } from '../programs/loyalty-catalog.service';
import { LoyaltyProgramsService } from '../programs/loyalty-programs.service';
import { type LoyaltyProgramRules, rewardLabel } from '../programs/program-rules';
import type { LoyaltyActor } from '../settings/loyalty-actor';

type Tx = Prisma.TransactionClient;
type CardFilter = (typeof LOYALTY_CARD_FILTERS)[number];

const LEDGER_ROWS = 100;
const SEARCH_WORDS = 8;

/** Premios que todavía se pueden reclamar. */
const claimable = (now: Date): Prisma.loyalty_rewardsWhereInput => ({
  status: { in: ['available', 'reserved'] },
  OR: [{ expires_at: null }, { expires_at: { gt: now } }],
});

const CARD = {
  id: true,
  status: true,
  cycle_no: true,
  stamps_balance: true,
  last_earned_at: true,
  created_at: true,
  customer: { select: { first_name: true, last_name: true, phone: true } },
  enrolled_store: { select: { name: true } },
  cycle_version: { select: { stamps_required: true } },
} satisfies Prisma.loyalty_accountsSelect;
type CardRow = Prisma.loyalty_accountsGetPayload<{ select: typeof CARD }>;

/** Basta para reconocer a la persona sin mostrar su número. */
export const maskPhone = (phone: string | null): string | null => {
  const digits = phone?.replace(/\D/g, '') ?? '';
  return digits.length >= 4 ? `••• ${digits.slice(-4)}` : null;
};

const nameOf = (person: { first_name: string; last_name: string } | null | undefined) =>
  person ? `${person.first_name} ${person.last_name}`.trim() : null;

const labelOf = (
  reward: {
    reward_type: string;
    reward_value: Prisma.Decimal | null;
    max_discount: Prisma.Decimal | null;
    product_name: string | null;
  },
  currency: string,
) =>
  rewardLabel(
    {
      reward_type: reward.reward_type as LoyaltyProgramRules['reward_type'],
      reward_value: reward.reward_value && Number(reward.reward_value),
      reward_max_discount: reward.max_discount && Number(reward.max_discount),
    },
    reward.product_name,
    currency,
  );

const summary = (row: CardRow, rewards: number) => ({
  id: row.id,
  status: row.status,
  cycle_no: row.cycle_no,
  customer_name: nameOf(row.customer),
  phone: maskPhone(row.customer.phone),
  stamps: row.stamps_balance,
  stamps_required: row.cycle_version.stamps_required,
  rewards,
  last_earned_at: row.last_earned_at,
  enrolled_at: row.created_at,
  enrolled_store: row.enrolled_store.name,
});

/** Las tarjetas de los clientes, con su libro y el ajuste a mano. */
@Injectable()
export class LoyaltyCustomersService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly programs: LoyaltyProgramsService,
    private readonly ledger: LoyaltyLedgerService,
    private readonly audit: AuditService,
  ) {}

  private get db(): Tx {
    return this.prisma.withoutScope() as unknown as Tx;
  }

  async list(
    actor: LoyaltyActor,
    { page, limit, search = '', filter }: { page: number; limit: number; search?: string; filter: CardFilter },
    now = new Date(),
  ) {
    const { current, past } = await this.programIds(actor);
    const program_ids = filter === 'past' ? past : current;
    const found = await this.searchCards(program_ids, search);
    const where: Prisma.loyalty_accountsWhereInput = {
      program_id: { in: program_ids },
      status: { not: 'closed' },
      ...(filter === 'in_progress' ? { stamps_balance: { gt: 0 } } : {}),
      ...(filter === 'owes' ? { stamps_balance: { lt: 0 } } : {}),
      ...(filter === 'with_reward' ? { rewards: { some: claimable(now) } } : {}),
      ...(found ? { id: { in: found } } : {}),
    };
    const [total, rows] = await Promise.all([
      this.db.loyalty_accounts.count({ where }),
      this.db.loyalty_accounts.findMany({
        where,
        select: { ...CARD, _count: { select: { rewards: { where: claimable(now) } } } },
        orderBy: [{ last_earned_at: { sort: 'desc', nulls: 'last' } }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);
    return { total, data: rows.map((row) => summary(row, row._count.rewards)) };
  }

  /** Cada palabra en el nombre, con tilde o sin ella, o en el celular. `null`: sin búsqueda. */
  private async searchCards(program_ids: number[], search: string): Promise<number[] | null> {
    const words = search.trim().split(/\s+/).filter(Boolean).slice(0, SEARCH_WORDS);
    if (!words.length) return null;
    if (!program_ids.length) return [];
    const matches = words.map((word) => {
      const pattern = `%${escapeLike(word.normalize('NFC'))}%`;
      return Prisma.sql`(
        public.immutable_unaccent(lower(concat_ws(' ', u.first_name, u.last_name)))
          LIKE public.immutable_unaccent(lower(${pattern}))
        OR u.phone LIKE ${pattern})`;
    });
    const rows = await this.db.$queryRaw<Array<{ id: number }>>(Prisma.sql`
      SELECT a.id
        FROM loyalty_accounts a
        JOIN users u ON u.id = a.customer_id
       WHERE a.program_id IN (${Prisma.join(program_ids)}) AND ${Prisma.join(matches, ' AND ')}`);
    return rows.map(({ id }) => id);
  }

  async detail(actor: LoyaltyActor, card_id: number, now = new Date()) {
    const { current, past } = await this.programIds(actor);
    const row = await this.db.loyalty_accounts.findFirst({
      where: { id: card_id, program_id: { in: [...current, ...past] } },
      select: {
        ...CARD,
        ledger: { orderBy: { id: 'desc' }, take: LEDGER_ROWS, include: { store: { select: { name: true } } } },
        rewards: { orderBy: { id: 'desc' }, take: 20, include: { used_store: { select: { name: true } } } },
      },
    });
    if (!row) throw new VendixHttpException(ErrorCodes.LOYALTY_CARD_NOT_FOUND);

    const sources = (type: string) =>
      row.ledger.flatMap((move) => (move.source_type === type && move.source_id ? [move.source_id] : []));
    const [currency, orders, layaways, actors] = await Promise.all([
      storeCurrency(this.db, actor.store_id),
      this.db.orders.findMany({ where: { id: { in: sources('order') } }, select: { id: true, order_number: true } }),
      this.db.layaway_plans.findMany({
        where: { id: { in: sources('layaway') } },
        select: { id: true, plan_number: true },
      }),
      this.db.users.findMany({
        where: { id: { in: row.ledger.flatMap((move) => move.actor_user_id ?? []) } },
        select: { id: true, first_name: true, last_name: true },
      }),
    ]);
    const numbers = new Map<string, string>([
      ...orders.map((order) => [`order:${order.id}`, order.order_number] as const),
      ...layaways.map((plan) => [`layaway:${plan.id}`, plan.plan_number] as const),
    ]);
    const live = (reward: { status: string; expires_at: Date | null }) =>
      ['available', 'reserved'].includes(reward.status) && (!reward.expires_at || reward.expires_at > now);
    return {
      ...summary(row, row.rewards.filter(live).length),
      /** Los que un ajuste puede anular: uno apartado en una cuenta ya no. */
      voidable_rewards: row.rewards.filter(
        (reward) => reward.source === 'cycle' && reward.status === 'available' && live(reward),
      ).length,
      ledger: row.ledger.map((move) => ({
        id: String(move.id),
        kind: move.kind,
        stamps: move.stamps,
        cycle_no: move.cycle_no,
        store: move.store.name,
        source_type: move.source_type,
        source_number: numbers.get(`${move.source_type}:${move.source_id}`) ?? null,
        reason: move.reason,
        actor: nameOf(actors.find((person) => person.id === move.actor_user_id)),
        created_at: move.created_at,
      })),
      /** Hay movimientos más viejos que no se muestran. */
      ledger_truncated: row.ledger.length === LEDGER_ROWS,
      reward_history: row.rewards.map((reward) => ({
        id: reward.id,
        label: labelOf(reward, currency),
        // Venció aunque el trabajo de la noche no lo haya marcado.
        status: reward.status === 'available' && !live(reward) ? 'expired' : reward.status,
        expires_at: reward.expires_at,
        used_at: reward.used_at,
        used_store: reward.used_store?.name ?? null,
      })),
    };
  }

  /** Los premios sin usar que vencen en los próximos `days` días, del más próximo al más lejano. */
  async expiringRewards(
    actor: LoyaltyActor,
    { days, limit }: { days: number; limit: number },
    now = new Date(),
  ) {
    const { current, past } = await this.programIds(actor);
    const where: Prisma.loyalty_rewardsWhereInput = {
      account: { program_id: { in: [...current, ...past] }, status: 'active' },
      status: { in: ['available', 'reserved'] },
      expires_at: { gt: now, lte: new Date(now.getTime() + days * 86_400_000) },
    };
    const [currency, total, rows] = await Promise.all([
      storeCurrency(this.db, actor.store_id),
      this.db.loyalty_rewards.count({ where }),
      this.db.loyalty_rewards.findMany({
        where,
        orderBy: [{ expires_at: 'asc' }, { id: 'asc' }],
        take: limit,
        select: {
          reward_type: true,
          reward_value: true,
          max_discount: true,
          product_name: true,
          status: true,
          expires_at: true,
          account: { select: { id: true, customer: CARD.customer } },
        },
      }),
    ]);
    return {
      total,
      data: rows.map((row) => ({
        card_id: row.account.id,
        customer_name: nameOf(row.account.customer),
        phone: maskPhone(row.account.customer.phone),
        label: labelOf(row, currency),
        /** Apartado en una cuenta sin cobrar. */
        reserved: row.status === 'reserved',
        expires_at: row.expires_at,
      })),
    };
  }

  async adjust(
    actor: LoyaltyActor,
    card_id: number,
    input: Pick<LoyaltyAdjustment, 'stamps' | 'reason' | 'idempotency_key' | 'expected'>,
    now = new Date(),
  ) {
    const { current, past } = await this.programIds(actor);
    const card = await this.db.loyalty_accounts.findFirst({
      where: { id: card_id, program_id: { in: [...current, ...past] } },
      select: { id: true, stamps_balance: true },
    });
    if (!card) throw new VendixHttpException(ErrorCodes.LOYALTY_CARD_NOT_FOUND);
    const { balance, written } = await this.ledger.adjust(
      card.id,
      { ...input, store_id: actor.store_id, actor_user_id: actor.user_id },
      now,
    );
    if (written) {
      await this.audit.log({
        userId: actor.user_id,
        storeId: actor.store_id,
        organizationId: actor.organization_id,
        action: 'LOYALTY_CARD_ADJUSTED',
        resource: AuditResource.SETTINGS,
        resourceId: card.id,
        oldValues: { stamps: card.stamps_balance },
        newValues: { stamps: balance, adjustment: input.stamps, reason: input.reason },
      });
    }
    return this.detail(actor, card.id, now);
  }

  /** El programa de hoy y los que terminaron aquí, cuyos premios todavía se reclaman. */
  private async programIds({ store_id }: LoyaltyActor): Promise<{ current: number[]; past: number[] }> {
    await this.programs.assertAvailable(store_id);
    const [joined, past] = await Promise.all([this.programs.joined(store_id), this.programs.past(store_id)]);
    return { current: joined ? [joined.id] : [], past: past.map(({ id }) => id) };
  }
}
