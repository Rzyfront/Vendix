import { Injectable, Logger } from '@nestjs/common';
import { S3Service } from '@common/services/s3.service';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { consentGranted } from '../../store/customers/consent/customer-consent';
import {
  canRedeemOnline,
  PROMOTION_CHANNELS,
  seesMovements,
  seesWholeCard,
} from '../../store/loyalty/cards/card-link.rules';
import {
  type LoyaltyCard,
  LoyaltyCardsService,
  type LoyaltyProgram,
  type LoyaltyVersion,
  type OpenProgram,
  storeReward,
} from '../../store/loyalty/cards/loyalty-cards.service';
import { GooglePassService } from '../../store/loyalty/passes/google/google-pass.service';
import { rewardStores } from '../../store/loyalty/programs/program-stores';
import {
  LoyaltyRewardsService,
  type PreparedLoyaltyReward,
} from '../../store/loyalty/rewards/loyalty-rewards.service';
import {
  isLoyaltyAvailable,
  isLoyaltyOpen,
  LoyaltySettingsService,
} from '../../store/loyalty/settings/loyalty-settings.service';
import { SubscriptionGateConfig } from '../../store/subscriptions/config/subscription-gate.config';
import { SubscriptionAccessService } from '../../store/subscriptions/services/subscription-access.service';
import { TablesService } from '../../store/tables/tables.service';
import type { EnrollLoyaltyDto, LoyaltyPreferencesDto, OrderOfferDto } from './dto/loyalty-public.dto';
import { LoyaltyLimitsService } from './loyalty-limits.service';
import type { LoyaltySite } from './loyalty-site.service';
import { mentionsGoogle, termsText, termsVersion } from './loyalty-terms';

const MOVEMENTS_SHOWN = 20;

/** QUI-1492 §7.2 — lo que el cliente ve y hace con su tarjeta, sin entrar con su cuenta. */
@Injectable()
export class EcommerceLoyaltyService {
  private readonly logger = new Logger(EcommerceLoyaltyService.name);
  /** Crear un cliente tarda más que encontrarlo: todas las altas responden igual de lento. */
  enroll_floor_ms = 1_500;

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly settings: LoyaltySettingsService,
    private readonly cards: LoyaltyCardsService,
    private readonly limits: LoyaltyLimitsService,
    private readonly tables: TablesService,
    private readonly access: SubscriptionAccessService,
    private readonly gate: SubscriptionGateConfig,
    private readonly s3: S3Service,
    private readonly google: GooglePassService,
    private readonly rewards: LoyaltyRewardsService,
  ) {}

  /** La oferta de la tienda, o `null` si hoy no recibe clientes nuevos. */
  async offer({ store_id, customer_id }: LoyaltySite) {
    const program = await this.offered(store_id);
    if (!program) return null;
    const [view, google, places, has_card] = await Promise.all([
      this.programView(program, program.current_version, store_id),
      this.google.available(store_id),
      this.places(store_id),
      customer_id !== null && this.cards.hasCard(customer_id, program.id),
    ]);
    return {
      ...view,
      /** La franja al abrir la tienda o la mesa. A quien ya entró y la tiene no se le ofrece. */
      on_store_qr: places.on_store_qr && !has_card,
      terms: {
        version: termsVersion(program.current_version.id, google),
        text: termsText(view.store_name, google),
      },
    };
  }

  /**
   * «Junta esta compra en tu tarjeta»: la oferta junto a un pedido, o `null`. Al invitado no
   * se le dice si su celular ya tenía tarjeta; `has_card` solo habla del enlace que su
   * teléfono ya guarda: la compra se junta a esa y no se activa otra.
   */
  async orderOffer(site: LoyaltySite, dto: OrderOfferDto, token?: unknown) {
    const { store_id, customer_id } = site;
    const program = await this.offered(store_id);
    if (!program || !(await this.places(store_id)).after_checkout) return null;
    const order_id = await this.orderFrom(site, dto);
    if (
      !order_id ||
      !(await this.cards.canJoinOrder(order_id, store_id, customer_id, program.current_version))
    ) {
      return null;
    }
    if (customer_id !== null && (await this.cards.hasCard(customer_id, program.id))) return null;
    const [view, has_card] = await Promise.all([
      this.programView(program, program.current_version, store_id),
      customer_id === null && this.cards.opensProgram(token, program.id, store_id),
    ]);
    return { ...view, has_card };
  }

  /** Junta el pedido a la tarjeta de ese enlace. La respuesta no dice si sumó ni de quién es. */
  async joinOrder(site: LoyaltySite, token: unknown, dto: OrderOfferDto): Promise<{ received: true }> {
    const card = await this.find(site, token);
    const program = await this.offered(site.store_id);
    if (!program) throw new VendixHttpException(ErrorCodes.LOYALTY_NOT_AVAILABLE);
    const order_id = await this.orderFrom(site, dto);
    if (
      order_id &&
      (await this.cards.canJoinOrder(order_id, site.store_id, site.customer_id, program.current_version))
    ) {
      await this.cards.joinOrder(card, order_id, site.store_id);
    }
    return { received: true };
  }

  /** La respuesta es la misma exista o no el cliente. */
  async enroll(
    site: LoyaltySite,
    dto: EnrollLoyaltyDto,
    from: { ip: string; device?: string },
  ): Promise<{ card_token: string }> {
    const program = await this.offered(site.store_id);
    if (!program) throw new VendixHttpException(ErrorCodes.LOYALTY_NOT_AVAILABLE);
    const phone = this.cards.normalizePhone(dto.phone);
    if (!phone) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        'Escribe un número de celular válido.',
        { field: 'phone' },
      );
    }
    const google = await this.google.available(site.store_id);
    if (dto.terms_version !== termsVersion(program.current_version.id, google)) {
      throw new VendixHttpException(ErrorCodes.LOYALTY_TERMS_CHANGED);
    }
    await this.limits.checkEnroll({ store_id: site.store_id, phone, ...from });

    const floor = new Promise((resolve) => setTimeout(resolve, this.enroll_floor_ms));
    try {
      const table = dto.table_token ? await this.openTable(dto.table_token, site.store_id) : null;
      const order_id =
        table?.order_id ??
        (await this.orderFrom(site, dto));
      const { card_token } = await this.cards.enroll({
        store_id: site.store_id,
        program,
        first_name: dto.first_name,
        last_name: dto.last_name || undefined,
        phone,
        marketing_opt_in: dto.marketing_opt_in,
        terms_version: dto.terms_version,
        source: dto.source,
        order_id,
        at_table: table !== null,
        session_customer_id: site.customer_id,
      });
      // El plano de mesas muestra el nombre del cliente.
      if (table) this.tables.announceTableChanged(site.store_id, table.table_id);
      return { card_token };
    } finally {
      await floor;
    }
  }

  /** `card_token` viene solo si el enlace cambió: el que se abrió ya no sirve. */
  async card(site: LoyaltySite, token: unknown) {
    await this.checkAvailable(site.store_id);
    const { card, card_token } = await this.cards.openLink(token, site.store_id, site.customer_id);
    return { ...(await this.cardView(card, site.store_id)), ...(card_token && { card_token }) };
  }

  async updatePreferences(site: LoyaltySite, token: unknown, dto: LoyaltyPreferencesDto) {
    await this.cards.updatePreferences(await this.find(site, token), {
      promotions: dto.promotions ?? undefined,
      notices: dto.notices ?? undefined,
    });
    return this.cardView(await this.find(site, token), site.store_id);
  }

  /** El enlace oficial para guardarla en Google Wallet. */
  async saveToGoogle(site: LoyaltySite, token: unknown): Promise<{ url: string }> {
    const card = await this.find(site, token);
    return { url: await this.google.saveUrl(card.id, site.store_id) };
  }

  /**
   * El código para usar un premio en un pedido en línea. Aquí todavía no se aparta. Solo
   * quien ya mostró la tarjeta en la caja, o entró con la cuenta de su dueño: con su cuenta
   * no hace falta el enlace.
   */
  async prepareReward(
    site: LoyaltySite,
    token: unknown,
    public_id: string,
  ): Promise<PreparedLoyaltyReward> {
    await this.checkAvailable(site.store_id);
    if (site.customer_id !== null) {
      const own = await this.prisma.loyalty_rewards.findFirst({
        where: { public_id, account: { customer_id: site.customer_id } },
        select: { id: true },
      });
      // Su cuenta vale por la tarjeta que se escanea en la caja.
      if (own) return this.rewards.prepare(own.id, site.store_id, true);
    }
    const { link_status, account } = await this.cards.findByToken(token, site.store_id);
    if (!canRedeemOnline(link_status) && site.customer_id !== account.customer_id) {
      throw new VendixHttpException(ErrorCodes.LOYALTY_REWARD_SIGN_IN);
    }
    const reward = await this.prisma.loyalty_rewards.findFirst({
      where: { public_id, account_id: account.id },
      select: { id: true },
    });
    if (!reward) throw new VendixHttpException(ErrorCodes.LOYALTY_REWARD_NOT_FOUND);
    // Su enlace confirmado o su cuenta valen por la tarjeta que se escanea en la caja.
    return this.rewards.prepare(reward.id, site.store_id, true);
  }

  /**
   * Los premios que se pueden usar al pagar, o `null` si no hay nada que mostrar. Con su
   * cuenta manda la cuenta; el enlace que recuerda el teléfono puede ser de otra persona.
   */
  async onlineRewards({ store_id, customer_id }: LoyaltySite, token: unknown) {
    if (!isLoyaltyOpen(await this.settings.switches(store_id))) return null;
    const found =
      customer_id !== null
        ? { can_use: true, rewards: await this.cards.customerRewards(customer_id, store_id) }
        : await this.cards.linkRewards(token, store_id);
    if (!found) return null;
    // El saldo a favor entra solo a la billetera: no se descuenta como un cupón.
    const rewards = found.rewards.filter(({ type }) => type !== 'store_credit');
    return found.can_use && rewards.length === 0 ? null : { can_use: found.can_use, rewards };
  }

  async close(site: LoyaltySite, token: unknown): Promise<{ closed: true }> {
    await this.cards.close(await this.find(site, token));
    return { closed: true };
  }

  // ── Interruptores ──────────────────────────────────────────────────────────

  private async offered(store_id: number): Promise<OpenProgram | null> {
    if (!isLoyaltyOpen(await this.settings.switches(store_id))) return null;
    if (this.gate.isEnforce()) {
      const { mode } = await this.access.canUseModule(store_id, 'store-operations');
      if (mode === 'block') return null;
    }
    return this.cards.openProgram(store_id);
  }

  /** Dónde la ofrece la tienda. Sin fila guardada valen los de fábrica: en todas partes. */
  private async places(store_id: number) {
    const row = await this.prisma.store_loyalty_settings.findUnique({
      where: { store_id },
      select: { offer_on_store_qr: true, offer_after_checkout: true },
    });
    return {
      on_store_qr: row?.offer_on_store_qr ?? true,
      after_checkout: row?.offer_after_checkout ?? true,
    };
  }

  /**
   * Con Vendix apagado no se mira el enlace. Si solo la apagó la tienda se sigue
   * viendo: la persona conserva su derecho a darse de baja.
   */
  private async find({ store_id }: LoyaltySite, token: unknown): Promise<LoyaltyCard> {
    await this.checkAvailable(store_id);
    return this.cards.findByToken(token, store_id);
  }

  private async checkAvailable(store_id: number): Promise<void> {
    if (!isLoyaltyAvailable(await this.settings.switches(store_id))) {
      throw new VendixHttpException(ErrorCodes.LOYALTY_NOT_AVAILABLE);
    }
  }

  // ── Mesa y pedido ──────────────────────────────────────────────────────────

  private async openTable(public_token: string, store_id: number) {
    const table = await this.prisma.withoutScope().tables.findFirst({
      where: { public_token, store_id },
      select: {
        id: true,
        sessions: {
          where: { closed_at: null },
          orderBy: { opened_at: 'desc' },
          take: 1,
          select: { order_id: true },
        },
      },
    });
    const order_id = table?.sessions[0]?.order_id;
    return table && order_id ? { table_id: table.id, order_id } : null;
  }

  /** El pedido del enlace; por su número, solo si es de quien entró con su cuenta. */
  private async orderFrom(
    { store_id, customer_id }: LoyaltySite,
    { order_token, order_id }: OrderOfferDto,
  ): Promise<number | null> {
    if (order_token) return this.orderOf(order_token, store_id);
    if (!order_id || customer_id === null) return null;
    const where = { id: order_id, store_id, customer_id };
    return (await this.prisma.orders.count({ where })) > 0 ? order_id : null;
  }

  private async orderOf(token: string, store_id: number): Promise<number | null> {
    const request = await this.prisma.withoutScope().invoice_data_requests.findFirst({
      where: { token, store_id, expires_at: { gt: new Date() } },
      select: { order_id: true },
    });
    return request?.order_id ?? null;
  }

  // ── Lo que se ve ───────────────────────────────────────────────────────────

  private async programView(program: LoyaltyProgram, version: LoyaltyVersion, store_id: number) {
    const store = await this.prisma.stores.findUniqueOrThrow({
      where: { id: store_id },
      select: { name: true, logo_url: true },
    });
    const number = (value: unknown) => (value === null ? null : Number(value));
    return {
      store_name: store.name,
      title: program.card_title || program.name,
      logo_url: await this.logo(program.logo_s3_key ?? store.logo_url),
      colors: { background: program.bg_color, text: program.fg_color, accent: program.accent_color },
      stamps_required: version.stamps_required,
      welcome_stamps: version.welcome_stamps,
      earn: {
        mode: version.earn_mode,
        min_purchase: Number(version.min_purchase),
        amount_per_stamp: number(version.amount_per_stamp),
        max_stamps_per_sale: version.max_stamps_per_sale,
        cooldown_minutes: version.cooldown_minutes,
      },
      reward: { ...storeReward(version, store_id), claim_days: version.claim_days },
      inactivity_months: version.inactivity_months,
      program_terms: version.terms_text,
      many_stores: rewardStores(program).length > 1,
      ...(await this.cards.validity(program)),
    };
  }

  /** Sin logo la tarjeta se ve igual de bien; un fallo al firmarlo no la tumba. */
  private async logo(key: string | null): Promise<string | null> {
    try {
      return (await this.s3.signUrl(key)) ?? null;
    } catch (error) {
      this.logger.warn(`Logo sin firmar: ${(error as Error).message}`);
      return null;
    }
  }

  /**
   * `new` y `unconfirmed` salen con la misma forma y el mismo `verified`: la
   * respuesta no dice si el celular ya era de un cliente. El nombre es siempre el
   * que escribió la persona en ESTE enlace.
   */
  private async cardView(card: LoyaltyCard, store_id: number) {
    const { account, link_status } = card;
    const whole = seesWholeCard(link_status);
    const { version, stamps, rewards, benefits, paused } = await this.cards.progress(card);
    const [program, movements, promotions, google] = await Promise.all([
      this.programView(account.program, version, store_id),
      seesMovements(link_status) ? this.movements(account.id) : [],
      this.acceptsPromotions(card),
      this.google.available(store_id),
    ]);
    // El permiso es de la sede donde se activó, aunque la vea en otra.
    const signup_store_name = card.store?.name ?? program.store_name;
    return {
      ...program,
      signup_store_name,
      holder_name: card.holder_name,
      scan_code: card.scan_code,
      verified: link_status === 'confirmed',
      paused,
      stamps,
      can_redeem: canRedeemOnline(link_status) && account.status === 'active',
      rewards,
      benefits,
      movements,
      /** Billeteras en las que hoy se puede guardar. */
      wallets: { google },
      preferences: {
        promotions,
        notices: whole ? account.notices_enabled : (card.notices_enabled ?? true),
      },
      terms: {
        version: card.terms_version,
        // Sin aceptación propia (enlace dado con su cuenta) se leen las de hoy.
        text: termsText(
          signup_store_name,
          card.terms_version ? mentionsGoogle(card.terms_version) : google,
        ),
        accepted_at: card.terms_version ? card.created_at : null,
      },
    };
  }

  private async movements(account_id: number) {
    const rows = await this.prisma.loyalty_ledger.findMany({
      where: { account_id },
      orderBy: { id: 'desc' },
      take: MOVEMENTS_SHOWN,
      select: {
        kind: true,
        stamps: true,
        created_at: true,
        store: { select: { name: true, timezone: true } },
      },
    });
    return rows.map(({ kind, stamps, created_at, store }) => ({
      kind,
      stamps,
      at: created_at,
      store_name: store.name,
      timezone: store.timezone,
    }));
  }

  private async acceptsPromotions(card: LoyaltyCard): Promise<boolean> {
    if (!seesWholeCard(card.link_status) || !card.store_id) return card.marketing_opt_in === true;
    const consent = await this.cards.consentOf(
      this.prisma,
      card.store_id,
      card.account.customer_id,
    );
    return PROMOTION_CHANNELS.some((channel) => consentGranted(consent[channel]));
  }
}
