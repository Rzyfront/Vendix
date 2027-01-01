import { Injectable, Logger } from '@nestjs/common';
import { type loyalty_program_versions as Version, Prisma } from '@prisma/client';
import { resolveTimezoneCascade } from '@common/utils/store-timezone.util';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { calculateVariantFinalPrice } from '../../taxes/utils/final-price.util';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { LOYALTY_MAX_ADJUSTMENT, LOYALTY_MIN_REASON } from '../loyalty.constants';
import { PROGRAM_STORE, rewardStores } from '../programs/program-stores';
import { type LoyaltyCreditEvent, LoyaltyCreditService } from '../rewards/loyalty-credit.service';
import {
  cardExpiresAt,
  expiredCorrection,
  expiredFromSale,
  nextCardStep,
  rewardExpiresAt,
} from '../rules/card-cycle';
import type {
  LoyaltyEarnMode,
  LoyaltyReason,
  LoyaltySource,
  LoyaltySourceType,
} from '../rules/loyalty-rules.types';
import { rewardProductName } from '../programs/program-rules';
import { FINISHED_CARD_REWARD } from '../programs/reward-variant.guard';
import { compareSales, type LoyaltyOwedStamps, owedStamps } from '../rules/sale-stamps';
import {
  isLoyaltyOpen,
  LoyaltySettingsService,
} from '../settings/loyalty-settings.service';
import { LoyaltyBalanceAlert } from './loyalty-balance.alert';
import { type LoyaltySale, readLoyaltySale } from './sale-facts.reader';

type Tx = Prisma.TransactionClient;

const CARD = { program: true, cycle_version: true } as const;
type Card = Prisma.loyalty_accountsGetPayload<{ include: typeof CARD }>;

/** Una tarjeta con su turno tomado. `balance` siempre es la suma del libro. */
interface LockedCard {
  tx: Tx;
  card: Card;
  balance: number;
  now: Date;
  /** Cambió algo que se ve en la tarjeta. */
  changed: boolean;
  /** Saldos a favor que entraron o salieron: se avisan al guardar. */
  credits: LoyaltyCreditEvent[];
}

/** A qué tarjeta va la venta, o por qué a ninguna. */
type Owner = ({ account_id: number } | { account_id: null; reason: LoyaltyReason }) & {
  /** La tarjeta que la tenía y debe soltarla: se volvió a cobrar con otro cliente. */
  leaves: number | null;
};

/** Qué venta mueve la tarjeta: queda como origen del premio que se gane. Un ajuste no tiene venta. */
interface Trigger {
  store_id: number;
  source?: LoyaltySource;
}

export interface LoyaltyAdjustment {
  /** De -3 a 3, nunca 0. */
  stamps: number;
  reason: string;
  /** Sede desde la que se corrige. */
  store_id: number;
  actor_user_id: number;
  /** Repetir la misma no vuelve a escribir. */
  idempotency_key: string;
  /** Cómo estaba la tarjeta cuando se aprobó. Si ya cambió, no se escribe. */
  expected?: { cycle_no: number; stamps: number };
}

/** `already`: ya lo tenía. Los tres últimos: no se le puede dar. */
export type CampaignBenefitOutcome =
  | 'granted'
  | 'already'
  | 'card_closed'
  | 'program_off'
  | 'not_eligible';

export interface LoyaltyEvaluation {
  account_id: number | null;
  /** Sellos que le corresponden hoy a la venta. */
  stamps: number;
  reason: LoyaltyReason | null;
  /** Avance de la tarjeta después de evaluarla; negativo si debe sellos. */
  balance: number | null;
}

export interface LoyaltyPreview {
  /** Sellos que sumaría la venta si se pagara completa ahora. */
  stamps: number;
  reason: LoyaltyReason | null;
  account_id: number | null;
}

/** El turno de la tarjeta lo esperan otras ventas de la misma tarjeta. */
const TRANSACTION = { maxWait: 15_000, timeout: 30_000 } as const;

/** Se decidieron al pagar: volver a activar el programa o la tarjeta no las cambia. */
const KEPT_REASONS: readonly string[] = ['program_inactive', 'card_blocked'];

/** Todavía no hay una venta pagada que medir. */
const UNMEASURED: ReadonlySet<LoyaltyReason | null> = new Set(['not_paid', 'sale_void']);

const toMoment = (row: { source_type: string; source_id: number; paid_at: Date | null }) => ({
  source: { type: row.source_type as LoyaltySourceType, id: row.source_id },
  paid_at: row.paid_at!,
});

/**
 * El programa no daba sellos cuando se pagó la venta. Se mira la hora del pago, no
 * cuándo se mide: lo pagado antes de pausar o de terminar conserva su sello.
 */
function stoppedAt(program: Card['program'], paid_at: Date | null): boolean {
  const { status, ends_at, paused_at, resumed_at } = program;
  if (!paid_at) return status !== 'active';
  if (paused_at && paid_at > paused_at && !(resumed_at && resumed_at >= paused_at && paid_at >= resumed_at)) {
    return true;
  }
  if (status === 'paused') return paused_at == null;
  if (status === 'ended') return ends_at == null || paid_at > ends_at;
  return status !== 'active';
}

const refused = (message: string) =>
  new VendixHttpException(ErrorCodes.LOYALTY_ADJUST_NOT_ALLOWED, message);

/** La venta cambió de cliente entre buscar la tarjeta y tomar su turno. */
class CardMoved extends Error {}

const earnRules = (version: Version) => ({
  earn_mode: version.earn_mode as LoyaltyEarnMode,
  min_purchase: Number(version.min_purchase),
  amount_per_stamp: version.amount_per_stamp == null ? null : Number(version.amount_per_stamp),
  max_stamps_per_sale: version.max_stamps_per_sale,
  cooldown_minutes: version.cooldown_minutes,
});

const sourceKey = (source: LoyaltySource) => ({
  source_type: source.type,
  source_id: source.id,
});

const minutesAfter = (date: Date, minutes: number): Date =>
  new Date(date.getTime() + minutes * 60_000);

/**
 * QUI-1492 — único que escribe en el libro de sellos. No suma ni resta «por
 * evento»: mira la venta, calcula cuántos sellos le corresponden y escribe la
 * diferencia. Repetirlo no cambia nada, y da igual en qué orden se llame.
 *
 * Los hechos de la venta se leen DESPUÉS de bloquear la tarjeta. Orden de los
 * candados: orden → tarjeta → premio → saldo; aquí la orden no se bloquea.
 */
@Injectable()
export class LoyaltyLedgerService {
  private readonly logger = new Logger(LoyaltyLedgerService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly settings: LoyaltySettingsService,
    private readonly alert: LoyaltyBalanceAlert,
    private readonly credit: LoyaltyCreditService,
  ) {}

  /** Pone al día los sellos de una venta. `null`: no existe o la tienda no tiene la función. */
  async evaluate(source: LoyaltySource, now = new Date()): Promise<LoyaltyEvaluation | null> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.evaluateOnce(source, now);
      } catch (error) {
        const raced =
          error instanceof CardMoved ||
          (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002');
        if (!raced || attempt === 3) throw error;
      }
    }
  }

  private async evaluateOnce(
    source: LoyaltySource,
    now: Date,
  ): Promise<LoyaltyEvaluation | null> {
    // `GlobalPrismaService` solo expone los modelos que declara; el cliente, todos.
    const db = this.prisma.withoutScope();
    const store_id = await this.storeOf(db, source);
    if (store_id == null || !isLoyaltyOpen(await this.settings.switches(store_id))) return null;

    // Solo para saber qué tarjeta bloquear; con el turno tomado se vuelve a leer.
    const sale = await readLoyaltySale(db, source);
    if (!sale) return null;
    const found = await this.findCard(db, sale);
    if (found.account_id == null && found.leaves == null) {
      return this.skip(db, sale, found.reason, now);
    }

    const ids = [found.leaves, found.account_id].filter((id): id is number => id != null);
    return this.withCards(ids, now, async (tx, cards) => {
      const fresh = await readLoyaltySale(tx, source);
      if (!fresh) return null;
      const again = await this.findCard(tx, fresh);
      if (again.account_id !== found.account_id || again.leaves !== found.leaves) {
        throw new CardMoved();
      }
      if (again.leaves != null) await this.release(cards.get(again.leaves)!, fresh);
      if (again.account_id == null) return this.skip(tx, fresh, again.reason, now);

      const locked = cards.get(again.account_id)!;
      const outcome = await this.applyAndSettle(locked, fresh);
      return {
        account_id: again.account_id,
        stamps: outcome.stamps,
        reason: outcome.reason,
        balance: locked.balance,
      };
    });
  }

  /** Escribe la venta en la tarjeta y deja al día las ventas y premios que dependen de ella. */
  private async applyAndSettle(locked: LockedCard, sale: LoyaltySale) {
    const outcome = await this.applySale(locked, sale);
    await this.applyFollowing(locked, sale.source, outcome.window);
    const trigger = { store_id: sale.store_id, source: sale.source };
    if (await this.settle(locked, trigger)) await this.reopenFullCard(locked);
    return outcome;
  }

  /** Quita de la tarjeta los sellos de la venta, que queda como si nadie la hubiera medido. */
  private async release(locked: LockedCard, sale: LoyaltySale): Promise<void> {
    await this.applyAndSettle(locked, { ...sale, paid_at: null, payment_dates: [] });
    await locked.tx.loyalty_evaluations.update({
      where: { source_type_source_id: sourceKey(sale.source) },
      data: { account_id: null, version: 0 },
    });
  }

  /**
   * Los sellos que daría una venta todavía sin pagar, con las mismas reglas de
   * `evaluate`. No bloquea ni escribe: la respuesta puede cambiar antes de cobrar.
   */
  async preview(
    sale: Pick<LoyaltySale, 'store_id' | 'customer_id' | 'lines'> & { order_id: number | null },
    now = new Date(),
  ): Promise<LoyaltyPreview> {
    const db = this.prisma.withoutScope();
    const { order_id, ...facts } = sale;
    const paid: LoyaltySale = {
      ...facts,
      // Una venta que aún no existe: ningún movimiento tiene el número 0.
      source: { type: 'order', id: order_id ?? 0 },
      enrolled_from_sale: false,
      void: false,
      balance_due: 0,
      paid_at: now,
      payment_dates: [now],
      undelivered_amount: 0,
    };
    const found = await this.findCard(db, paid);
    if (found.account_id == null) return { stamps: 0, reason: found.reason, account_id: null };
    const card = await db.loyalty_accounts.findUniqueOrThrow({
      where: { id: found.account_id },
      include: CARD,
    });
    const locked = { tx: db, card, balance: card.stamps_balance, now, changed: false, credits: [] };
    const { owed } = await this.measure(locked, paid);
    return { stamps: owed.stamps, reason: owed.reason, account_id: card.id };
  }

  /** El sello de regalo, una sola vez por tarjeta. */
  async welcome(account_id: number, now = new Date()): Promise<void> {
    await this.withOpenCard(account_id, now, async (locked) => {
      const { tx, card } = locked;
      const stamps = card.cycle_version.welcome_stamps;
      const idempotency_key = `welcome:${card.id}`;
      if (stamps <= 0 || (await tx.loyalty_ledger.count({ where: { idempotency_key } })) > 0) return;
      await this.append(locked, {
        store_id: card.enrolled_store_id,
        kind: 'welcome',
        stamps,
        source_type: 'system',
        idempotency_key,
      });
      // Si se inscribió desde una compra, el regalo puede ser el sello que faltaba. El
      // premio queda a nombre de la última compra: sin compras, el regalo no alcanza.
      const last = await tx.loyalty_evaluations.findFirst({
        where: { account_id: card.id, desired_stamps: { gt: 0 } },
        orderBy: [{ paid_at: 'desc' }, { id: 'desc' }],
      });
      if (!last) return;
      const trigger = { store_id: last.store_id, source: toMoment(last).source };
      if (await this.settle(locked, trigger)) await this.reopenFullCard(locked);
    });
  }

  /** Vence los premios sin reclamar y, si el programa lo pide, los sellos sin uso. */
  async expire(account_id: number, now = new Date()): Promise<void> {
    await this.withOpenCard(account_id, now, async (locked) => {
      const { tx, card } = locked;
      const { count } = await tx.loyalty_rewards.updateMany({
        where: { account_id: card.id, status: 'available', expires_at: { lte: now } },
        data: { status: 'expired' },
      });
      if (count > 0) locked.changed = true;
      if (locked.balance <= 0) return;

      const { _max } = await tx.loyalty_evaluations.aggregate({
        where: { account_id: card.id, qualifying_amount: { gt: 0 } },
        _max: { paid_at: true },
      });
      const since = _max.paid_at && _max.paid_at > card.created_at ? _max.paid_at : card.created_at;
      const expires_at = cardExpiresAt(since, card.cycle_version.inactivity_months);
      if (!expires_at || expires_at > now) return;
      const last = await tx.loyalty_ledger.aggregate({
        where: { account_id: card.id },
        _max: { id: true },
      });
      await this.append(locked, {
        store_id: card.enrolled_store_id,
        kind: 'expire',
        stamps: -locked.balance,
        source_type: 'system',
        idempotency_key: `expire:${card.id}:${last._max.id}`,
      });
      // La tarjeta empieza de nuevo: con las reglas de hoy.
      await this.useCurrentVersion(locked);
    });
  }

  /**
   * Corrige sellos a mano. Agrega un movimiento con su motivo: el libro no se edita.
   * Quitar más de los que hay anula el último premio sin usar y reabre esa tarjeta.
   */
  async adjust(
    account_id: number,
    { stamps, reason, store_id, actor_user_id, idempotency_key: key, expected }: LoyaltyAdjustment,
    now = new Date(),
  ): Promise<{ balance: number; written: boolean }> {
    const why = reason.trim();
    if (!Number.isInteger(stamps) || stamps === 0 || Math.abs(stamps) > LOYALTY_MAX_ADJUSTMENT) {
      throw refused(`El ajuste va de 1 a ${LOYALTY_MAX_ADJUSTMENT} sellos.`);
    }
    if (why.length < LOYALTY_MIN_REASON) {
      throw refused(`Escribe el motivo con al menos ${LOYALTY_MIN_REASON} letras.`);
    }
    const idempotency_key = `manual:${account_id}:${key}`;
    return this.withCard(account_id, now, async (locked) => {
      const { tx, card } = locked;
      if ((await tx.loyalty_ledger.count({ where: { idempotency_key } })) > 0) {
        return { balance: locked.balance, written: false };
      }
      if (expected && (card.cycle_no !== expected.cycle_no || locked.balance !== expected.stamps)) {
        throw refused('La tarjeta cambió después de la vista previa, así que no se aplicó nada.');
      }
      if (card.status !== 'active') throw refused('Esta tarjeta ya no está activa.');
      const { status, ends_at } = card.program;
      if (stamps > 0 && (status === 'ended' || (ends_at != null && ends_at <= now))) {
        throw refused('El programa ya terminó: no se pueden sumar sellos.');
      }
      if (stamps > 0 && locked.balance >= 0 && (await this.isFull(locked))) {
        throw refused('Esta tarjeta ya se completó y el programa no empieza otra.');
      }
      await this.append(locked, {
        store_id,
        kind: 'manual',
        stamps,
        source_type: 'manual',
        reason: why.slice(0, 200),
        actor_user_id,
        idempotency_key,
      });
      if (await this.settle(locked, { store_id })) await this.reopenFullCard(locked);
      if (stamps < 0 && locked.balance < 0) {
        throw refused('La tarjeta no tiene tantos sellos para quitar.');
      }
      return { balance: locked.balance, written: true };
    });
  }

  /**
   * Entrega el beneficio de una campaña a una tarjeta, una sola vez. «Premio adelantado»
   * da ya el premio y la tarjeta vuelve a 0; el doble sello y el cupón solo quedan
   * anotados. Lo entregado no se quita al cancelar la campaña.
   */
  async grantCampaignBenefit(
    benefit_id: number,
    account_id: number,
    now = new Date(),
  ): Promise<CampaignBenefitOutcome> {
    return this.withCard(account_id, now, async (locked) => {
      const { tx, card } = locked;
      const id = { benefit_id, account_id };
      if (await tx.loyalty_benefit_accounts.findUnique({ where: { benefit_id_account_id: id } })) {
        return 'already';
      }
      const benefit = await tx.loyalty_benefits.findUniqueOrThrow({ where: { id: benefit_id } });
      if (card.status !== 'active' || benefit.program_id !== card.program_id) return 'card_closed';
      if (stoppedAt(card.program, now)) return 'program_off';
      const early = benefit.kind === 'early_reward';
      // Debe sellos, o ya completó la única tarjeta que da el programa.
      if (early && (locked.balance < 0 || (await this.isFull(locked)))) return 'not_eligible';

      await tx.loyalty_benefit_accounts.create({ data: id });
      // La tarjeta muestra el beneficio.
      locked.changed = true;
      if (!early) return 'granted';

      const trigger = { store_id: benefit.store_id };
      const reward = await this.createReward(locked, trigger, { source: 'campaign', benefit_id });
      // El libro no guarda movimientos de 0 sellos.
      if (locked.balance > 0) {
        await this.append(locked, {
          store_id: benefit.store_id,
          kind: 'campaign_close',
          stamps: -locked.balance,
          source_type: 'reward',
          source_id: reward.id,
          reward_id: reward.id,
          benefit_id,
          idempotency_key: `campaign_close:${benefit_id}:${account_id}`,
        });
      }
      card.cycle_no += 1;
      await this.useCurrentVersion(locked);
      await this.grantCredits(locked);
      return 'granted';
    });
  }

  // ── La tarjeta y su turno ──────────────────────────────────────────────────

  /**
   * Como `withCard`, si alguna sede que entrega sus premios tiene la función encendida:
   * los de un programa que ya terminó también vencen.
   */
  private async withOpenCard(
    account_id: number,
    now: Date,
    work: (locked: LockedCard) => Promise<void>,
  ): Promise<void> {
    const account = await this.prisma.loyalty_accounts.findUnique({
      where: { id: account_id },
      select: {
        program: { select: { ends_at: true, stores: { select: PROGRAM_STORE } } },
      },
    });
    for (const store_id of account ? rewardStores(account.program) : []) {
      if (isLoyaltyOpen(await this.settings.switches(store_id))) {
        return this.withCard(account_id, now, work);
      }
    }
  }

  private withCard<T>(
    account_id: number,
    now: Date,
    work: (locked: LockedCard) => Promise<T>,
  ): Promise<T> {
    return this.withCards([account_id], now, (_tx, cards) => work(cards.get(account_id)!));
  }

  /** El turno de una o dos tarjetas, siempre de menor a mayor: dos ventas no se traban. */
  private async withCards<T>(
    account_ids: number[],
    now: Date,
    work: (tx: Tx, cards: ReadonlyMap<number, LockedCard>) => Promise<T>,
  ): Promise<T> {
    const saved = await this.prisma.$transaction(async (tx: Tx) => {
      const cards = new Map<number, LockedCard>();
      for (const id of [...account_ids].sort((a, b) => a - b)) {
        cards.set(id, await this.lockCard(tx, id, now));
      }
      const result = await work(tx, cards);
      for (const locked of cards.values()) {
        if (locked.changed) await this.saveCard(locked);
      }
      return { result, credits: [...cards.values()].flatMap((locked) => locked.credits) };
    }, TRANSACTION);
    await this.credit.announce(saved.credits);
    return saved.result;
  }

  private async lockCard(tx: Tx, account_id: number, now: Date): Promise<LockedCard> {
    await tx.$queryRaw`SELECT id FROM loyalty_accounts WHERE id = ${account_id} FOR UPDATE`;
    const card = await tx.loyalty_accounts.findUniqueOrThrow({
      where: { id: account_id },
      include: CARD,
    });
    const { _sum } = await tx.loyalty_ledger.aggregate({
      where: { account_id },
      _sum: { stamps: true },
    });
    const balance = _sum.stamps ?? 0;
    if (balance !== card.stamps_balance) {
      this.logger.error(
        `Tarjeta ${account_id}: el avance guardado (${card.stamps_balance}) no es la suma del libro (${balance}); manda el libro`,
      );
      // Sin esperarlo: el turno de la tarjeta no se alarga por un aviso.
      void this.alert.report(card.organization_id, [account_id]);
    }
    return { tx, card, balance, now, changed: balance !== card.stamps_balance, credits: [] };
  }

  private async saveCard({ tx, card, balance }: LockedCard): Promise<void> {
    const { _max } = await tx.loyalty_evaluations.aggregate({
      where: { account_id: card.id, desired_stamps: { gt: 0 } },
      _max: { paid_at: true },
    });
    await tx.loyalty_accounts.update({
      where: { id: card.id },
      data: {
        stamps_balance: balance,
        cycle_no: card.cycle_no,
        cycle_version_id: card.cycle_version_id,
        last_earned_at: _max.paid_at,
      },
    });
    await tx.loyalty_passes.updateMany({
      where: { card: { account_id: card.id }, status: { in: ['created', 'installed'] } },
      data: { content_version: { increment: 1 } },
    });
  }

  private async append(
    locked: LockedCard,
    row: Omit<
      Prisma.loyalty_ledgerUncheckedCreateInput,
      'account_id' | 'organization_id' | 'cycle_no'
    >,
  ): Promise<void> {
    const { tx, card } = locked;
    await tx.loyalty_ledger.create({
      data: {
        ...row,
        account_id: card.id,
        organization_id: card.organization_id,
        cycle_no: card.cycle_no,
      },
    });
    locked.balance += row.stamps;
    locked.changed = true;
  }

  // ── De quién es la venta ───────────────────────────────────────────────────

  private async storeOf(tx: Tx, source: LoyaltySource): Promise<number | null> {
    const query = { where: { id: source.id }, select: { store_id: true } };
    const row =
      source.type === 'order'
        ? await tx.orders.findUnique(query)
        : await tx.layaway_plans.findUnique(query);
    return row?.store_id ?? null;
  }

  /**
   * Una venta ya medida se queda en su tarjeta aunque cambien el cliente o el programa,
   * mientras siga vigente el pago con que se midió. Si ese pago ya no está y se cobró de
   * nuevo con otro cliente, es de quien estaba en el cobro nuevo.
   */
  private async findCard(tx: Tx, sale: LoyaltySale): Promise<Owner> {
    const prior = await tx.loyalty_evaluations.findUnique({
      where: { source_type_source_id: sourceKey(sale.source) },
      select: {
        account_id: true,
        version: true,
        paid_at: true,
        account: { select: { customer_id: true } },
      },
    });
    let leaves: number | null = null;
    if (prior?.account_id != null && prior.version > 0) {
      const measured_at = prior.paid_at?.getTime() ?? 0;
      const paid_again =
        sale.paid_at != null &&
        sale.paid_at.getTime() > measured_at &&
        !sale.payment_dates.some((date) => date.getTime() === measured_at);
      if (!paid_again || prior.account?.customer_id === sale.customer_id) {
        return { account_id: prior.account_id, leaves };
      }
      leaves = prior.account_id;
    }
    const none = (reason: LoyaltyReason): Owner => ({ account_id: null, reason, leaves });
    const joined = await tx.loyalty_program_stores.findFirst({
      where: { store_id: sale.store_id, active: true },
      select: { program_id: true },
    });
    if (!joined) return none('no_program');
    if (sale.customer_id == null) return none('no_customer');
    const account = await tx.loyalty_accounts.findUnique({
      where: {
        program_id_customer_id: { program_id: joined.program_id, customer_id: sale.customer_id },
      },
      select: { id: true },
    });
    return account ? { account_id: account.id, leaves } : none('no_card');
  }

  /** Deja dicho por qué la venta no llegó a ninguna tarjeta. */
  private async skip(
    tx: Tx,
    sale: LoyaltySale,
    reason: LoyaltyReason,
    now: Date,
  ): Promise<LoyaltyEvaluation> {
    const data = {
      store_id: sale.store_id,
      account_id: null,
      status: 'skipped',
      reason_code: reason,
      qualifying_amount: 0,
      desired_stamps: 0,
      net_stamps: 0,
      paid_at: sale.paid_at,
      customer_id_at_payment: null,
      evaluated_at: now,
      version: 0,
    };
    const { count } = await tx.loyalty_evaluations.updateMany({
      where: { ...sourceKey(sale.source), version: 0 },
      data,
    });
    if (count === 0) {
      await tx.loyalty_evaluations.createMany({
        data: { ...sourceKey(sale.source), ...data },
        skipDuplicates: true,
      });
    }
    return { account_id: null, stamps: 0, reason, balance: null };
  }

  // ── Los sellos de una venta ────────────────────────────────────────────────

  /** Lo que la venta merece hoy y lo que ya tiene en el libro. Solo lee. */
  private async measure(locked: LockedCard, sale: LoyaltySale) {
    const { tx, card } = locked;
    const saved = await tx.loyalty_evaluations.findUnique({
      where: { source_type_source_id: sourceKey(sale.source) },
    });
    // Lo que se midió para la tarjeta de otro cliente no cuenta para esta.
    const prior = saved?.account_id === card.id ? saved : null;
    const measured = prior != null && prior.version > 0;
    const gate = measured ? null : await this.gate(locked, sale, prior);
    const version = measured
      ? await tx.loyalty_program_versions.findUniqueOrThrow({
          where: {
            program_id_version: { program_id: card.program_id, version: prior.version },
          },
        })
      : card.cycle_version;

    const rows = await tx.loyalty_ledger.findMany({
      where: { account_id: card.id, ...sourceKey(sale.source) },
      select: { stamps: true, benefit_id: true },
      orderBy: { id: 'asc' },
    });
    const net = rows.reduce((sum, row) => sum + row.stamps, 0);
    const benefit = await this.doubleStamp(locked, sale, rows);
    const owed: LoyaltyOwedStamps = gate
      ? { stamps: 0, reason: gate, qualifying_amount: 0 }
      : owedStamps(
          { ...sale, lines: await this.earningLines(tx, sale, version) },
          sale.source,
          earnRules(version),
          {
            stamped: await this.stampedBefore(locked, sale, version.cooldown_minutes),
            multiplier: benefit?.multiplier ?? 1,
            // Una venta que ya dio sello lo conserva, y una deuda siempre se puede pagar.
            card_full: net <= 0 && locked.balance >= 0 && (await this.isFull(locked)),
          },
        );
    return { prior, measured, gate, version, rows, net, benefit, owed };
  }

  /**
   * Escribe la diferencia entre lo que la venta merece y lo que tiene en el libro.
   * `window`: desde y hasta cuándo pudo cambiar la espera de otras ventas.
   */
  private async applySale(
    locked: LockedCard,
    sale: LoyaltySale,
  ): Promise<{
    stamps: number;
    reason: LoyaltyReason | null;
    window: { from: Date; to: Date } | null;
  }> {
    const { tx, card } = locked;
    const where = { source_type_source_id: sourceKey(sale.source) };
    const { prior, measured, gate, version, rows, net, benefit, owed } = await this.measure(locked, sale);

    const difference = owed.stamps - net;
    if (difference !== 0) {
      // La secuencia es de la venta, no de la tarjeta: pudo pasar antes por otra.
      const { _max } = await tx.loyalty_ledger.aggregate({
        where: sourceKey(sale.source),
        _max: { source_seq: true },
      });
      const source_seq = (_max.source_seq ?? 0) + 1;
      const movement = `${sale.source.type}:${sale.source.id}:${source_seq}`;
      await this.append(locked, {
        store_id: sale.store_id,
        kind: difference > 0 ? 'purchase' : 'reversal',
        stamps: difference,
        ...sourceKey(sale.source),
        source_seq,
        benefit_id: benefit?.id ?? null,
        idempotency_key: movement,
      });
      if (rows.length > 0) {
        await this.correctExpired(locked, sale, difference, movement);
      }
    }

    const counted = measured || (gate == null && sale.paid_at != null && !UNMEASURED.has(owed.reason));
    // Sin pagar del todo, conserva la fecha del pago con que se midió (ver `findCard`).
    const measured_at = measured ? (prior?.paid_at ?? null) : null;
    const data = {
      store_id: sale.store_id,
      account_id: card.id,
      status: 'done',
      reason_code: owed.reason,
      qualifying_amount: owed.qualifying_amount,
      desired_stamps: owed.stamps,
      net_stamps: owed.stamps,
      paid_at: owed.reason === 'not_paid' ? (measured_at ?? sale.paid_at) : (sale.paid_at ?? measured_at),
      customer_id_at_payment: card.customer_id,
      evaluated_at: locked.now,
      version: counted ? version.version : 0,
    };
    await tx.loyalty_evaluations.upsert({
      where,
      create: { ...sourceKey(sale.source), ...data },
      update: data,
    });

    const moments = [prior?.paid_at, data.paid_at].filter((date): date is Date => date != null);
    const moved = prior?.paid_at?.getTime() !== data.paid_at?.getTime();
    const affects = (prior?.desired_stamps ?? 0) !== owed.stamps || (moved && owed.stamps > 0);
    return {
      stamps: owed.stamps,
      reason: owed.reason,
      window:
        affects && moments.length > 0
          ? {
              from: new Date(Math.min(...moments.map((date) => date.getTime()))),
              to: new Date(Math.max(...moments.map((date) => date.getTime()))),
            }
          : null,
    };
  }

  /** Lo que impide medir una venta por primera vez. Después ya no se mira. */
  private async gate(
    { tx, card }: LockedCard,
    sale: LoyaltySale,
    prior: { reason_code: string | null; paid_at: Date | null } | null,
  ): Promise<LoyaltyReason | null> {
    const { program } = card;
    const paid_at = sale.paid_at;
    // Ya se decidió con este mismo pago: reactivar el programa no la trae de vuelta.
    if (
      prior?.reason_code &&
      KEPT_REASONS.includes(prior.reason_code) &&
      prior.paid_at?.getTime() === paid_at?.getTime()
    ) {
      return prior.reason_code as LoyaltyReason;
    }
    if (card.status !== 'active') return 'card_blocked';
    if (stoppedAt(program, paid_at)) return 'program_inactive';
    if (!paid_at) return null;
    if (program.ends_at && paid_at > program.ends_at) return 'program_inactive';
    const joined = await tx.loyalty_program_stores.findFirst({
      where: { program_id: card.program_id, store_id: sale.store_id },
      select: { joined_at: true },
    });
    if ((program.starts_at && paid_at < program.starts_at) || !joined || paid_at < joined.joined_at) {
      return 'before_program';
    }
    return paid_at < card.created_at && !sale.enrolled_from_sale ? 'before_card' : null;
  }

  /**
   * Si la compra, ya pagada, cumple para dar sello con esas condiciones. No mira la espera
   * ni la tarjeta. Solo lee.
   */
  async qualifies(source: LoyaltySource, version: Version): Promise<boolean> {
    const db = this.prisma.withoutScope();
    const sale = await readLoyaltySale(db, source);
    if (!sale) return false;
    const lines = await this.earningLines(db, sale, version);
    const facts =
      sale.balance_due > 0.01 || !sale.paid_at
        ? // Lo que falta por pagar no es algo que la ruta dejó de entregar.
          { ...sale, lines, balance_due: 0, paid_at: new Date(), undelivered_amount: 0 }
        : { ...sale, lines };
    const context = { stamped: [], multiplier: 1, card_full: false };
    return owedStamps(facts, source, earnRules(version), context).stamps > 0;
  }

  private async earningLines(tx: Tx, sale: LoyaltySale, version: Version) {
    if (version.earn_mode !== 'product') {
      return sale.lines.map((line) => ({ ...line, earns: false }));
    }
    const items = await tx.loyalty_program_items.findMany({ where: { version_id: version.id } });
    const equivalents = await tx.loyalty_program_store_items.findMany({
      where: { version_id: version.id, store_id: sale.store_id, role: 'earn' },
    });
    const products = new Set(items.map((item) => item.product_id));
    const categories = new Set(items.map((item) => item.category_id));
    return sale.lines.map((line) => ({
      ...line,
      earns:
        line.product_id != null &&
        (products.has(line.product_id) ||
          line.category_ids.some((id) => categories.has(id)) ||
          equivalents.some(
            (item) =>
              item.product_id === line.product_id &&
              (item.variant_id == null || item.variant_id === line.variant_id),
          )),
    }));
  }

  /** Doble sello: cuenta la hora del pago, y solo para quien lo recibió. */
  private async doubleStamp(
    { tx, card }: LockedCard,
    sale: LoyaltySale,
    rows: ReadonlyArray<{ benefit_id: number | null }>,
  ): Promise<{ id: number; multiplier: number } | null> {
    // Terminar antes la campaña no le quita el doble a una venta que ya lo tuvo.
    const kept = rows.find((row) => row.benefit_id != null)?.benefit_id;
    if (kept == null && !sale.paid_at) return null;
    return tx.loyalty_benefits.findFirst({
      where:
        kept != null
          ? { id: kept }
          : {
              program_id: card.program_id,
              store_id: sale.store_id,
              kind: 'double_stamp',
              multiplier: { gt: 1 },
              starts_at: { lte: sale.paid_at! },
              OR: [{ ends_at: null }, { ends_at: { gt: sale.paid_at! } }],
              accounts: { some: { account_id: card.id, status: 'active' } },
            },
      orderBy: [{ multiplier: 'desc' }, { id: 'asc' }],
      select: { id: true, multiplier: true },
    });
  }

  private async stampedBefore({ tx, card }: LockedCard, sale: LoyaltySale, cooldown_minutes: number) {
    if (!sale.paid_at || cooldown_minutes <= 0) return [];
    const rows = await tx.loyalty_evaluations.findMany({
      where: {
        account_id: card.id,
        desired_stamps: { gt: 0 },
        paid_at: { gt: minutesAfter(sale.paid_at, -cooldown_minutes), lte: sale.paid_at },
        NOT: sourceKey(sale.source),
      },
      select: { source_type: true, source_id: true, paid_at: true },
    });
    return rows.map(toMoment);
  }

  /**
   * La espera solo mira hacia atrás: si una venta cambió, las que siguen se vuelven
   * a medir en orden, hasta que ninguna cambie.
   */
  private async applyFollowing(
    locked: LockedCard,
    source: LoyaltySource,
    window: { from: Date; to: Date } | null,
  ): Promise<void> {
    if (!window) return;
    const { tx, card } = locked;
    const { _max } = await tx.loyalty_program_versions.aggregate({
      where: { program_id: card.program_id },
      _max: { cooldown_minutes: true },
    });
    const cooldown = _max.cooldown_minutes ?? 0;
    if (cooldown <= 0) return;
    const rows = await tx.loyalty_evaluations.findMany({
      where: {
        account_id: card.id,
        version: { gt: 0 },
        paid_at: { gte: window.from },
        NOT: sourceKey(source),
      },
      select: { source_type: true, source_id: true, paid_at: true },
    });
    let until = minutesAfter(window.to, cooldown);
    for (const next of rows.map(toMoment).sort(compareSales)) {
      if (next.paid_at >= until) return;
      const sale = await readLoyaltySale(tx, next.source);
      if (!sale) continue;
      const outcome = await this.applySale(locked, sale);
      if (outcome.window) {
        const reach = minutesAfter(outcome.window.to, cooldown);
        if (reach > until) until = reach;
      }
    }
  }

  /** Devolver una compra cuyos sellos ya vencieron no deja debiendo esos sellos. */
  private async correctExpired(
    locked: LockedCard,
    sale: LoyaltySale,
    difference: number,
    movement: string,
  ): Promise<void> {
    const key = `${sale.source.type}:${sale.source.id}`;
    const rows = await locked.tx.loyalty_ledger.findMany({
      where: { account_id: locked.card.id, kind: { notIn: ['complete', 'reward_void', 'campaign_close'] } },
      select: { id: true, kind: true, stamps: true, source_type: true, source_id: true, idempotency_key: true },
      orderBy: { id: 'asc' },
    });
    const mine = `expire:${key}:`;
    const first = rows.find((row) => `${row.source_type}:${row.source_id}` === key);
    // Los ajustes de otras compras también son `expire`: el vencimiento lleva el número de la tarjeta.
    const expiry = rows.find(
      (row) =>
        first != null &&
        row.id > first.id &&
        row.idempotency_key.startsWith(`expire:${locked.card.id}:`),
    );
    if (!expiry) return;

    // Sellos que tenía cada origen al vencer, en el orden en que llegaron.
    const had = new Map<string, number>();
    for (const row of rows) {
      if (row.id >= expiry.id) break;
      if (row.kind === 'expire') continue;
      const from = row.source_id == null ? `${row.id}` : `${row.source_type}:${row.source_id}`;
      had.set(from, (had.get(from) ?? 0) + row.stamps);
    }
    const origins = [...had];
    const position = origins.findIndex(([from]) => from === key);
    const later = origins.slice(position + 1).reduce((sum, [, stamps]) => sum + stamps, 0);
    const restored = rows
      .filter((row) => row.idempotency_key.startsWith(mine))
      .reduce((sum, row) => sum + row.stamps, 0);
    const expired = expiredFromSale(had.get(key) ?? 0, { expired: -expiry.stamps, later });
    const stamps = expiredCorrection(difference, { expired: expired - restored, restored });
    if (stamps === 0) return;
    await this.append(locked, {
      store_id: sale.store_id,
      kind: 'expire',
      stamps,
      source_type: 'system',
      idempotency_key: `expire:${movement}`,
    });
  }

  // ── Completar y anular ─────────────────────────────────────────────────────

  private async isFull({ tx, card }: LockedCard): Promise<boolean> {
    return (
      (await tx.loyalty_rewards.count({
        where: { account_id: card.id, ...FINISHED_CARD_REWARD },
      })) > 0
    );
  }

  /** Deja la tarjeta al día con su libro. `true` si anuló algún premio. */
  private async settle(locked: LockedCard, trigger: Trigger): Promise<boolean> {
    const { tx, card } = locked;
    let voided = false;
    for (;;) {
      const reward =
        locked.balance < 0
          ? await tx.loyalty_rewards.findFirst({
              where: {
                account_id: card.id,
                source: 'cycle',
                // El saldo a favor ya entró, pero todavía se puede retirar.
                status: { in: ['available', 'credited'] },
                OR: [{ expires_at: null }, { expires_at: { gt: locked.now } }],
              },
              orderBy: { cycle_no: 'desc' },
              include: { program_version: true },
            })
          : null;
      const step = nextCardStep({
        balance: locked.balance,
        stamps_required: card.cycle_version.stamps_required,
        card_full: locked.balance > 0 && (await this.isFull(locked)),
        has_unused_reward: reward != null,
      });
      if (step == null) {
        await this.grantCredits(locked);
        return voided;
      }
      if (step === 'complete') {
        await this.complete(locked, trigger);
        continue;
      }
      if (reward!.status === 'credited') {
        const withdrawn = await this.credit.withdrawInTx(tx, reward!, locked.now);
        locked.changed = true;
        // Ya lo gastó: el sello queda en contra.
        if (!withdrawn) continue;
        locked.credits.push(withdrawn);
      } else {
        // Alguien pudo apartarlo mientras tanto: entonces ya cuenta como usado.
        const { count } = await tx.loyalty_rewards.updateMany({
          where: { id: reward!.id, status: 'available' },
          data: { status: 'voided' },
        });
        if (count === 0) continue;
      }
      voided = true;
      // Si era el de la última tarjeta, esa se vuelve a abrir con sus condiciones.
      if (reward!.cycle_no === card.cycle_no - 1) {
        card.cycle_no = reward!.cycle_no;
        card.cycle_version = reward!.program_version;
        card.cycle_version_id = reward!.program_version_id;
      }
      await this.append(locked, {
        store_id: trigger.store_id,
        kind: 'reward_void',
        stamps: reward!.program_version.stamps_required,
        source_type: 'reward',
        source_id: reward!.id,
        reward_id: reward!.id,
        idempotency_key: `reward_void:${reward!.id}`,
      });
    }
  }

  /** El saldo a favor no se reclama: entra apenas la tarjeta queda al día. */
  private async grantCredits(locked: LockedCard): Promise<void> {
    const { tx, card, now } = locked;
    if (locked.balance < 0) return;
    const pending = await tx.loyalty_rewards.findMany({
      where: { account_id: card.id, reward_type: 'store_credit', status: 'available' },
      orderBy: { id: 'asc' },
    });
    for (const reward of pending) {
      const granted = await this.credit.grantInTx(tx, reward, card.customer_id, now);
      if (!granted) continue;
      locked.credits.push(granted);
      locked.changed = true;
    }
  }

  private async complete(locked: LockedCard, trigger: Trigger): Promise<void> {
    const { card } = locked;
    const { stamps_required } = card.cycle_version;
    const reward = await this.createReward(locked, trigger, { source: 'cycle' });
    await this.append(locked, {
      store_id: trigger.store_id,
      kind: 'complete',
      stamps: -stamps_required,
      source_type: 'reward',
      source_id: reward.id,
      reward_id: reward.id,
      idempotency_key: `complete:${reward.id}`,
    });
    card.cycle_no += 1;
    await this.useCurrentVersion(locked);
  }

  /** El premio de la tarjeta empezada, con las condiciones que se le prometieron. */
  private async createReward(
    { tx, card, now }: LockedCard,
    trigger: Trigger,
    origin: { source: 'cycle' } | { source: 'campaign'; benefit_id: number },
  ) {
    const version = card.cycle_version;
    return tx.loyalty_rewards.create({
      data: {
        organization_id: card.organization_id,
        account_id: card.id,
        program_version_id: version.id,
        cycle_no: card.cycle_no,
        ...origin,
        earned_store_id: trigger.store_id,
        earned_source_type: trigger.source?.type,
        earned_source_id: trigger.source?.id,
        reward_type: version.reward_type,
        reward_value: version.reward_value,
        max_discount: version.reward_max_discount,
        ...(version.reward_type === 'product'
          ? await this.rewardProduct(tx, version, trigger.store_id)
          : {}),
        // El saldo a favor no vence.
        expires_at:
          version.reward_type === 'store_credit'
            ? null
            : rewardExpiresAt(now, version.claim_days, await this.timezone(tx, trigger.store_id)),
      },
    });
  }

  /** La tarjeta empezada conserva sus reglas; la que empieza toma las de hoy. */
  private async useCurrentVersion({ tx, card }: LockedCard): Promise<void> {
    const { current_version_id } = card.program;
    if (current_version_id == null || current_version_id === card.cycle_version_id) return;
    card.cycle_version = await tx.loyalty_program_versions.findUniqueOrThrow({
      where: { id: current_version_id },
    });
    card.cycle_version_id = current_version_id;
  }

  /** Copia de lo prometido, con su valor de hoy por si el producto se archiva. */
  private async rewardProduct(tx: Tx, version: Version, store_id: number) {
    const equivalent = await tx.loyalty_program_store_items.findFirst({
      where: { version_id: version.id, store_id, role: 'reward' },
      select: { product_id: true, variant_id: true },
    });
    const product_id = equivalent?.product_id ?? version.reward_product_id;
    const variant_id = equivalent ? equivalent.variant_id : version.reward_variant_id;
    if (product_id == null) return {};
    const product = await tx.products.findUnique({
      where: { id: product_id },
      include: {
        product_tax_assignments: { include: { tax_categories: { include: { tax_rates: true } } } },
      },
    });
    if (!product) return {};
    const variant =
      variant_id == null
        ? null
        : await tx.product_variants.findUnique({ where: { id: variant_id } });
    return {
      product_id,
      variant_id,
      product_name: rewardProductName(product, variant, 255),
      fallback_value: calculateVariantFinalPrice(
        variant as Parameters<typeof calculateVariantFinalPrice>[0],
        product as unknown as Parameters<typeof calculateVariantFinalPrice>[1],
      ),
    };
  }

  private async timezone(tx: Tx, store_id: number): Promise<string> {
    const store = await tx.stores.findUnique({
      where: { id: store_id },
      select: { timezone: true, store_settings: { select: { settings: true } } },
    });
    const general = (store?.store_settings?.settings as { general?: { timezone?: string } } | null)
      ?.general;
    return resolveTimezoneCascade(store?.timezone, general?.timezone);
  }

  /**
   * «Termina al completar»: al anularse el premio la tarjeta vuelve a recibir
   * sellos, y las ventas que se quedaron por fuera entran en orden.
   */
  private async reopenFullCard(locked: LockedCard): Promise<void> {
    const { tx, card } = locked;
    const waiting = await tx.loyalty_evaluations.findMany({
      where: { account_id: card.id, reason_code: 'card_full', paid_at: { not: null } },
      select: { source_type: true, source_id: true, paid_at: true },
    });
    for (const next of waiting.map(toMoment).sort(compareSales)) {
      if (await this.isFull(locked)) return;
      const sale = await readLoyaltySale(tx, next.source);
      if (!sale) continue;
      const outcome = await this.applySale(locked, sale);
      await this.applyFollowing(locked, next.source, outcome.window);
      await this.settle(locked, { store_id: sale.store_id, source: next.source });
    }
  }
}
