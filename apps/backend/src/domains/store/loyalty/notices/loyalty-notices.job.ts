import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { SubscriptionGateConfig } from '../../subscriptions/config/subscription-gate.config';
import { SubscriptionAccessService } from '../../subscriptions/services/subscription-access.service';
import { seesWholeCard } from '../cards/card-link.rules';
import { dayText, rewardText } from '../passes/google/google-pass.content';
import { IssuerHealthService } from '../passes/issuer-health.service';
import { PassIssuerRevokedError, safeReason, type WalletPlatform } from '../passes/pass-platform';
import { PassSyncJob } from '../passes/pass-sync.job';
import type { LoyaltyPlatform } from '../settings/loyalty-platform';
import { LoyaltySettingsService } from '../settings/loyalty-settings.service';
import { LoyaltyNoticeMessages, type MessageTarget } from './loyalty-notice-messages.service';
import { LoyaltyNoticePlanner, noticeStore, type NoticeStore } from './loyalty-notice-planner.service';
import {
  frequencyTurn,
  googleTurn,
  MAX_ATTEMPTS,
  momentTurn,
  NOTICE_KINDS,
  type NoticeChannel,
  noticeClass,
  noticeKey,
  type NoticeKind,
  type NoticeText,
  noticeText,
  soundsOn,
  type Turn,
} from './notice-rules';

const BATCH = 5;
const CYCLE_BUDGET_MS = 50_000;
const SEND_TIMEOUT_MS = 15_000;
/** Pasado este tiempo, quien lo enviaba se murió a la mitad. */
const STUCK_MS = 5 * 60_000;
const RETRY_MINUTES = [1, 10];
const DAY = 86_400_000;
/** Cuánto se ve en la tarjeta un aviso sin fecha propia. */
const VISIBLE_DAYS = 7;

const NOTICE = {
  reward: { include: { product: { select: { name: true } } } },
  benefit: { include: { campaign: { select: { status: true } } } },
  account: {
    include: {
      program: { select: { status: true, ends_at: true } },
      cycle_version: {
        include: { reward_product: { select: { name: true } }, reward_variant: { select: { name: true } } },
      },
      customer: { select: { id: true, first_name: true, phone: true, email: true } },
      cards: {
        where: { link_status: { not: 'revoked' } },
        select: {
          link_status: true,
          passes: {
            where: { status: { in: ['created', 'installed'] }, object_ref: { not: null } },
            select: { id: true, issuer_id: true, platform: true, status: true, installed_at: true },
          },
        },
      },
    },
  },
} satisfies Prisma.loyalty_noticesInclude;
type Notice = Prisma.loyalty_noticesGetPayload<{ include: typeof NOTICE }>;
type Pass = Notice['account']['cards'][number]['passes'][number] & { platform: WalletPlatform };
type Tx = Prisma.TransactionClient;

interface Due {
  id: number;
  organization_id: number;
  store_id: number;
  customer_id: number;
}

/** Un aviso ya apartado y por dónde va a sonar. */
interface Claimed {
  notice: Notice;
  store: NoticeStore;
  text: NoticeText;
  until: Date;
  way: { pass: Pass } | { target: MessageTarget };
}

/**
 * QUI-1492 §11 — envía los avisos anotados, cada minuto y solo en el worker. Todo se
 * vuelve a leer con el turno de la persona tomado: quien apagó los avisos, usó el premio
 * o ya recibió uno hoy no recibe otro, aunque dos servidores corran a la vez.
 */
@Injectable()
export class LoyaltyNoticesJob {
  private readonly logger = new Logger('loyalty-notices');
  private running = false;
  private planning = false;
  /** Para las pruebas. */
  clock = (): Date => new Date();

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly settings: LoyaltySettingsService,
    private readonly planner: LoyaltyNoticePlanner,
    private readonly messages: LoyaltyNoticeMessages,
    private readonly health: IssuerHealthService,
    private readonly passes: PassSyncJob,
    private readonly gate: SubscriptionGateConfig,
    private readonly access: SubscriptionAccessService,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async handle(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const { enabled } = await this.settings.platform();
      if (!enabled) return;
      await this.releaseStuck();
      await this.planner.rewardsReady(this.clock());
      const startedAt = Date.now();
      while ((await this.runBatch()) > 0 && Date.now() - startedAt < CYCLE_BUDGET_MS);
    } catch (error) {
      this.logger.error(`No se pudieron revisar los avisos: ${safeReason(error)}`);
    } finally {
      this.running = false;
    }
  }

  /** Después de una compra. Nunca falla: quien llama no espera el resultado. */
  prompt(): Promise<void> {
    return this.handle();
  }

  @Cron(CronExpression.EVERY_10_MINUTES)
  async planCommercial(): Promise<void> {
    if (this.planning) return;
    this.planning = true;
    try {
      await this.planner.commercial(this.clock());
    } catch (error) {
      this.logger.error(`No se pudieron anotar los avisos: ${safeReason(error)}`);
    } finally {
      this.planning = false;
    }
  }

  /** Uno por persona a la vez. Devuelve cuántos miró. */
  async runBatch(): Promise<number> {
    const open = await this.settings.openStores();
    if (!open.length) return 0;
    const due = await this.prisma.$queryRaw<Due[]>(Prisma.sql`
      SELECT DISTINCT ON (n.organization_id, a.customer_id) n.id, n.organization_id, n.store_id, a.customer_id
        FROM loyalty_notices n
        JOIN loyalty_accounts a ON a.id = n.account_id
       WHERE n.status = 'scheduled' AND n.store_id = ANY(${open}::int[])
         AND (n.not_before IS NULL OR n.not_before <= ${this.clock()})
       ORDER BY n.organization_id, a.customer_id, array_position(${[...NOTICE_KINDS]}::text[], n.kind::text), n.id
       LIMIT ${BATCH}::int`);
    await Promise.all(due.map((row) => this.process(row)));
    return due.length;
  }

  private async process(due: Due): Promise<void> {
    try {
      const suspended = await this.suspended(due.store_id);
      const first = await this.claim(due, { suspended });
      if (!first) return;
      if ((await this.deliver(first)) === 'not_saved') {
        // Ya no la tiene en la billetera: el otro medio, con todo revisado de nuevo.
        const second = await this.claim(due, { suspended, without_wallet: true });
        if (second) await this.deliver(second);
      }
    } catch (error) {
      this.logger.error(`Aviso ${due.id}: ${safeReason(error)}`);
      await this.prisma.loyalty_notices
        .updateMany({
          where: { id: due.id, status: 'scheduled' },
          data: { not_before: this.minutesAhead(5), last_error: safeReason(error) },
        })
        .catch(() => undefined);
    }
  }

  // ── Apartar ────────────────────────────────────────────────────────────────

  private claim(due: Due, options: { suspended: boolean; without_wallet?: boolean }): Promise<Claimed | null> {
    return this.prisma.$transaction(async (tx: Tx) => {
      const turn = `loyalty-notice:${due.organization_id}:${due.customer_id}`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${turn}))`;
      const notice = await tx.loyalty_notices.findFirst({
        where: { id: due.id, status: 'scheduled' },
        include: NOTICE,
      });
      if (!notice) return null;
      const now = this.clock();
      const vendix = await this.settings.platform();
      const store = await noticeStore(tx, notice.store_id);
      const decided = await this.decide(tx, { notice, store, vendix, now, ...options });
      if ('go' in decided) {
        if (!decided.go) {
          await tx.loyalty_notices.update({
            where: { id: notice.id },
            data:
              'skip' in decided
                ? { status: 'skipped', skip_reason: decided.skip }
                : { not_before: decided.wait_until },
          });
        }
        return null;
      }
      const { way } = decided;
      await tx.loyalty_notices.update({
        where: { id: notice.id },
        data: {
          status: 'sending',
          channel: 'pass' in way ? way.pass.platform : way.target.channel,
          sent_at: now,
          attempts: { increment: 1 },
          last_error: null,
        },
      });
      const ends_at = notice.reward?.expires_at ?? notice.benefit?.ends_at ?? null;
      const visible = new Date(now.getTime() + VISIBLE_DAYS * DAY);
      return {
        notice: { ...notice, attempts: notice.attempts + 1 },
        store,
        text: this.text(notice, store),
        until: ends_at && ends_at < visible ? ends_at : visible,
        way,
      };
    });
  }

  private async decide(
    tx: Tx,
    input: {
      notice: Notice;
      store: NoticeStore;
      vendix: LoyaltyPlatform;
      now: Date;
      suspended: boolean;
      without_wallet?: boolean;
    },
  ): Promise<Turn | { way: Claimed['way'] }> {
    const { notice, store, vendix, now } = input;
    const { account } = notice;
    const kind = notice.kind as NoticeKind;
    const skip = (reason: string): Turn => ({ go: false, skip: reason });
    if (input.suspended) return skip('store_suspended');
    if (kind === 'reward_ready' && vendix.mute_reward_ready) return skip('muted');
    if (kind === 'reward_expiring' && vendix.mute_reward_expiring) return skip('muted');
    if (account.status !== 'active') return skip('card_closed');
    if (!account.notices_enabled) return skip('notices_off');
    const mine =
      notice.benefit_id === null
        ? null
        : await tx.loyalty_benefit_accounts.findUnique({
            where: { benefit_id_account_id: { benefit_id: notice.benefit_id, account_id: account.id } },
            select: { status: true },
          });
    const over = isOver(notice, store.timezone, now, mine?.status === 'active');
    if (over) return skip(over);
    const cards = account.cards.filter((card) => seesWholeCard(card.link_status));
    if (!cards.length) return skip('unconfirmed_link');

    const moment = {
      kind,
      created_at: notice.created_at,
      ends_at: notice.reward?.expires_at ?? notice.benefit?.ends_at ?? null,
      timezone: store.timezone,
      now,
    };
    const window = momentTurn(moment);
    if (!window.go) return window;

    // Un intento que se cortó pudo haber sonado: solo se repite por el mismo medio.
    const maybe_sounded = notice.sent_at !== null;
    const pass = input.without_wallet
      ? undefined
      : await this.walletPass(kind, vendix, cards.flatMap((card) => card.passes) as Pass[]);
    let way: Claimed['way'];
    let channel: NoticeChannel;
    if (pass) {
      way = { pass };
      channel = pass.platform;
    } else {
      if (noticeClass(kind) === 'service') return skip('no_wallet');
      if (maybe_sounded) return skip('maybe_sent');
      const target = await this.messages.target(tx, store, account.customer);
      if ('skip' in target) return skip(target.skip);
      way = { target };
      channel = target.channel;
    }

    if (noticeClass(kind) === 'commercial') {
      const prior = await tx.loyalty_notices.findMany({
        where: {
          id: { not: notice.id },
          organization_id: notice.organization_id,
          account: { customer_id: account.customer_id },
          class: 'commercial',
          sent_at: { gt: new Date(now.getTime() - 8 * DAY) },
        },
        select: { sent_at: true, channel: true },
      });
      const turn = frequencyTurn({
        ...moment,
        channel,
        per_week: store.notices?.notices_per_week ?? 0,
        prior: prior.map((row) => ({ contacted_at: row.sent_at!, channel: row.channel })),
      });
      if (!turn.go) return turn;
    }
    if (channel === 'google') {
      const sounded = await tx.loyalty_notices.findMany({
        where: {
          id: { not: notice.id },
          account_id: account.id,
          channel: 'google',
          sent_at: { gt: new Date(now.getTime() - DAY) },
        },
        select: { sent_at: true },
      });
      const turn = googleTurn(kind, sounded.map((row) => row.sent_at!), moment.ends_at, now);
      if (!turn.go) return turn;
    }
    return { way };
  }

  /** Un solo pase, aunque la persona tenga varios enlaces: el que guardó de último. */
  private async walletPass(kind: NoticeKind, vendix: LoyaltyPlatform, passes: Pass[]): Promise<Pass | undefined> {
    const usable = passes
      .filter(({ platform }) => vendix[platform] && this.health.wallet(platform) && soundsOn(platform, kind))
      .sort(
        (a, b) =>
          Number(b.status === 'installed') - Number(a.status === 'installed') ||
          (b.installed_at?.getTime() ?? 0) - (a.installed_at?.getTime() ?? 0) ||
          b.id - a.id,
      );
    for (const pass of usable) {
      if ((await this.health.find(pass.issuer_id))?.status === 'active') return pass;
    }
    return undefined;
  }

  private text(notice: Notice, store: NoticeStore): NoticeText {
    const { account, reward } = notice;
    const version = account.cycle_version;
    return noticeText({
      kind: notice.kind as NoticeKind,
      store: store.name,
      reward: reward
        ? rewardText(
            {
              type: reward.reward_type,
              name: reward.product_name ?? reward.product?.name ?? null,
              value: numberOf(reward.reward_value),
              max_discount: numberOf(reward.max_discount),
            },
            store.currency,
          )
        : rewardText(
            {
              type: version.reward_type,
              name: [version.reward_product?.name, version.reward_variant?.name].filter(Boolean).join(' · ') || null,
              value: numberOf(version.reward_value),
              max_discount: numberOf(version.reward_max_discount),
            },
            store.currency,
          ),
      credited: reward?.reward_type === 'store_credit',
      until: reward?.expires_at ? dayText(reward.expires_at, store.timezone) : null,
      stamps: account.stamps_balance,
      required: version.stamps_required,
      message: notice.benefit?.message ?? null,
    });
  }

  // ── Enviar ─────────────────────────────────────────────────────────────────

  private async deliver(claimed: Claimed): Promise<'done' | 'not_saved'> {
    const { notice, store, text, way } = claimed;
    try {
      if ('target' in way) {
        const outcome = await this.messages.send(notice, store, way.target, text);
        if (outcome.status === 'sent') await this.settle(notice, { status: 'sent' });
        else if (outcome.status === 'opted_out') {
          await this.settle(notice, { status: 'skipped', skip_reason: 'opted_out', sent_at: null });
        } else {
          await this.failed(notice, outcome.reason, outcome);
        }
        return 'done';
      }
      const { pass } = way;
      // El aviso y la tarjeta dicen lo mismo cuando suena.
      await this.passes.syncNow(pass.id);
      const still = await this.prisma.loyalty_accounts.findFirst({
        where: { id: notice.account_id, status: 'active', notices_enabled: true },
        select: { id: true },
      });
      if (!still) {
        await this.settle(notice, { status: 'skipped', skip_reason: 'notices_off', sent_at: notice.sent_at });
        return 'done';
      }
      const issuer = await this.health.find(pass.issuer_id);
      const wallet = this.health.wallet(pass.platform);
      if (issuer?.status !== 'active' || !wallet) {
        await this.failed(notice, 'El emisor está detenido', { retry: true, maybe_sent: false });
        return 'done';
      }
      try {
        const outcome = await wallet.notify(
          pass,
          this.health.credentials(issuer),
          { id: `aviso_${notice.id}`, ...text, until: claimed.until },
          AbortSignal.timeout(SEND_TIMEOUT_MS),
        );
        if (outcome === 'sent') {
          await this.settle(notice, { status: 'sent' });
          return 'done';
        }
      } catch (error) {
        if (error instanceof PassIssuerRevokedError) await this.health.revoke(issuer, safeReason(error));
        throw error;
      }
      // `sent_at` vuelve a lo que era: este intento no sonó.
      await this.settle(notice, { status: 'scheduled', channel: 'card', sent_at: notice.sent_at, attempts: { decrement: 1 } });
      return 'not_saved';
    } catch (error) {
      await this.failed(notice, safeReason(error), { retry: 'pass' in way, maybe_sent: true });
      return 'done';
    }
  }

  private async failed(notice: Notice, reason: string, how: { retry: boolean; maybe_sent: boolean }): Promise<void> {
    this.logger.warn(`Aviso ${notice.id}, intento ${notice.attempts}: ${reason}`);
    const again = how.retry && notice.attempts < MAX_ATTEMPTS;
    await this.settle(notice, {
      status: again ? 'scheduled' : 'failed',
      last_error: reason,
      // Si pudo sonar, sigue contando para los límites de la persona.
      ...(!how.maybe_sent && { sent_at: notice.sent_at }),
      ...(again && { not_before: this.minutesAhead(RETRY_MINUTES[notice.attempts - 1]) }),
    });
  }

  /** Solo quien lo apartó lo cierra. */
  private async settle(notice: Notice, data: Prisma.loyalty_noticesUpdateManyMutationInput): Promise<void> {
    await this.prisma.loyalty_notices.updateMany({
      where: { id: notice.id, status: 'sending', attempts: notice.attempts },
      data,
    });
  }

  /**
   * El servidor se apagó a la mitad. En Google se mira primero si ya llegó, así que se
   * repite; por WhatsApp o correo no hay cómo saberlo y no se repite.
   */
  private async releaseStuck(): Promise<void> {
    const stuck = { status: 'sending', updated_at: { lt: new Date(Date.now() - STUCK_MS) } };
    const wallets = { in: this.health.connected() as string[] };
    await this.prisma.loyalty_notices.updateMany({
      where: { ...stuck, channel: wallets, attempts: { lt: MAX_ATTEMPTS } },
      data: { status: 'scheduled', last_error: 'El envío se cortó' },
    });
    const lost = await this.prisma.loyalty_notices.findMany({ where: stuck, select: { id: true, crm_message_id: true } });
    if (!lost.length) return;
    await this.prisma.crm_messages.updateMany({
      where: { id: { in: lost.flatMap((row) => row.crm_message_id ?? []) }, status: 'sending' },
      data: { status: 'failed', error_code: 'UNKNOWN', failed_at: new Date() },
    });
    await this.prisma.loyalty_notices.updateMany({
      where: { ...stuck, id: { in: lost.map((row) => row.id) } },
      data: { status: 'failed', last_error: 'El envío se cortó' },
    });
  }

  /** §12 — con la suscripción suspendida no hay avisos. */
  private async suspended(store_id: number): Promise<boolean> {
    if (!this.gate.isEnforce()) return false;
    return (await this.access.canUseModule(store_id, 'store-operations')).mode === 'block';
  }

  private minutesAhead(minutes: number): Date {
    return new Date(this.clock().getTime() + minutes * 60_000);
  }
}

const numberOf = (value: Prisma.Decimal | null): number | null => (value === null ? null : Number(value));

/** Lo que decía el aviso ya no es cierto. */
function isOver(notice: Notice, timezone: string, now: Date, has_benefit: boolean): string | null {
  const { account, reward, benefit } = notice;
  const { program } = account;
  const running = program.status === 'active' && (!program.ends_at || program.ends_at > now);
  switch (notice.kind as NoticeKind) {
    case 'reward_ready':
      // El saldo a favor se acredita solo, al ganarlo.
      return reward?.status === 'available' || reward?.status === 'credited' ? null : 'reward_gone';
    case 'reward_expiring':
      return reward?.status === 'available' &&
        reward.expires_at &&
        notice.dedupe_key === noticeKey.reward_expiring(reward.id, reward.expires_at, timezone)
        ? null
        : 'reward_gone';
    case 'one_left':
      if (!running) return 'program_off';
      return notice.dedupe_key === noticeKey.one_left(account.id, account.cycle_no) &&
        account.stamps_balance === account.cycle_version.stamps_required - 1
        ? null
        : 'progress_changed';
    case 'away':
      if (!running) return 'program_off';
      return account.last_earned_at &&
        notice.dedupe_key === noticeKey.away(account.id, account.last_earned_at) &&
        account.stamps_balance > 0
        ? null
        : 'came_back';
    case 'benefit': {
      if (!running) return 'program_off';
      if (!benefit || !has_benefit) return 'ended';
      if (benefit.campaign?.status === 'cancelled') return 'cancelled';
      return benefit.message ? null : 'no_message';
    }
    default:
      return 'unknown';
  }
}
