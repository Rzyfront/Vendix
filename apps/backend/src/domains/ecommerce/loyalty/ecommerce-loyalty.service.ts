import { Injectable, Logger } from '@nestjs/common';
import { S3Service } from '@common/services/s3.service';
import { localDateString, resolveTimezoneCascade } from '@common/utils/store-timezone.util';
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
} from '../../store/loyalty/cards/loyalty-cards.service';
import { hasEnded } from '../../store/loyalty/programs/loyalty-programs.service';
import {
  isLoyaltyAvailable,
  isLoyaltyOpen,
  LoyaltySettingsService,
} from '../../store/loyalty/settings/loyalty-settings.service';
import { SubscriptionGateConfig } from '../../store/subscriptions/config/subscription-gate.config';
import { SubscriptionAccessService } from '../../store/subscriptions/services/subscription-access.service';
import { TablesService } from '../../store/tables/tables.service';
import type { EnrollLoyaltyDto, LoyaltyPreferencesDto } from './dto/loyalty-public.dto';
import { LoyaltyLimitsService } from './loyalty-limits.service';
import type { LoyaltySite } from './loyalty-site.service';
import { termsText, termsVersion } from './loyalty-terms';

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
  ) {}

  /** La oferta de la tienda, o `null` si hoy no recibe clientes nuevos. */
  async offer({ store_id }: LoyaltySite) {
    const program = await this.offered(store_id);
    if (!program) return null;
    const view = await this.programView(program, program.current_version, store_id);
    return {
      ...view,
      terms: {
        version: termsVersion(program.current_version.id),
        text: termsText(view.store_name),
      },
    };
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
    if (dto.terms_version !== termsVersion(program.current_version.id)) {
      throw new VendixHttpException(ErrorCodes.LOYALTY_TERMS_CHANGED);
    }
    await this.limits.checkEnroll({ store_id: site.store_id, phone, ...from });

    const floor = new Promise((resolve) => setTimeout(resolve, this.enroll_floor_ms));
    try {
      const table = dto.table_token ? await this.openTable(dto.table_token, site.store_id) : null;
      const order_id =
        table?.order_id ??
        (dto.order_token ? await this.orderOf(dto.order_token, site.store_id) : null);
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
    // Lo que se gana en esta sede: su equivalente, como al entregar el premio.
    const equivalent = version.store_items.find((item) => item.store_id === store_id);
    const product = equivalent ? equivalent.product : version.reward_product;
    const variant = equivalent ? equivalent.variant : version.reward_variant;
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
      reward: {
        type: version.reward_type,
        name:
          [product?.name, variant && (variant.name ?? variant.sku)].filter(Boolean).join(' · ') ||
          null,
        value: number(version.reward_value),
        max_discount: number(version.reward_max_discount),
        claim_days: version.claim_days,
      },
      inactivity_months: version.inactivity_months,
      program_terms: version.terms_text,
      many_stores: program.stores.length > 1,
      ...(await this.validity(program)),
    };
  }

  /** Primer y último día, en la hora de la tienda dueña (Ley 1480 de 2011, art. 33). */
  private async validity({ owner_store_id, status, starts_at, ends_at }: LoyaltyProgram) {
    const owner = await this.prisma.stores.findUniqueOrThrow({
      where: { id: owner_store_id },
      select: { timezone: true, store_settings: { select: { settings: true } } },
    });
    const settings = owner.store_settings?.settings as { general?: { timezone?: string } } | null;
    const timezone = resolveTimezoneCascade(owner.timezone, settings?.general?.timezone);
    return {
      starts_on: starts_at && localDateString(starts_at, timezone),
      ends_on: ends_at && localDateString(ends_at, timezone),
      ended: hasEnded({ status, ends_at }, new Date()),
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
    const version = whole
      ? account.cycle_version
      : (account.program.current_version ?? account.cycle_version);
    const [program, stamps, rewards, movements, promotions] = await Promise.all([
      this.programView(account.program, version, store_id),
      whole ? account.stamps_balance : this.stampsOfThisPhone(card.id, account.id, version),
      whole ? this.rewards(account.id) : [],
      seesMovements(link_status) ? this.movements(account.id) : [],
      this.acceptsPromotions(card),
    ]);
    // El permiso es de la sede donde se activó, aunque la vea en otra.
    const signup_store_name = card.store?.name ?? program.store_name;
    return {
      ...program,
      signup_store_name,
      holder_name: card.holder_name,
      scan_code: card.scan_code,
      verified: link_status === 'confirmed',
      paused: whole && account.status === 'blocked',
      stamps: Math.min(Math.max(stamps, 0), version.stamps_required),
      can_redeem: canRedeemOnline(link_status) && account.status === 'active',
      rewards,
      movements,
      preferences: {
        promotions,
        notices: whole ? account.notices_enabled : (card.notices_enabled ?? true),
      },
      terms: {
        version: card.terms_version,
        text: termsText(signup_store_name),
        accepted_at: card.terms_version ? card.created_at : null,
      },
    };
  }

  /** El regalo y las compras hechas desde ese teléfono; nada anterior. */
  private async stampsOfThisPhone(card_id: number, account_id: number, version: LoyaltyVersion) {
    const orders = await this.prisma.loyalty_card_orders.findMany({
      where: { card_id },
      select: { order_id: true },
    });
    const { _sum } = await this.prisma.loyalty_evaluations.aggregate({
      where: {
        account_id,
        source_type: 'order',
        source_id: { in: orders.map((row) => row.order_id) },
      },
      _sum: { net_stamps: true },
    });
    return version.welcome_stamps + (_sum.net_stamps ?? 0);
  }

  private async rewards(account_id: number) {
    const rows = await this.prisma.loyalty_rewards.findMany({
      where: {
        account_id,
        status: { in: ['available', 'reserved'] },
        OR: [{ expires_at: null }, { expires_at: { gt: new Date() } }],
      },
      orderBy: [{ expires_at: 'asc' }, { id: 'asc' }],
    });
    return rows.map((row) => ({
      id: row.public_id,
      type: row.reward_type,
      name: row.product_name,
      value: row.reward_value === null ? null : Number(row.reward_value),
      max_discount: row.max_discount === null ? null : Number(row.max_discount),
      expires_at: row.expires_at,
      reserved: row.status === 'reserved',
    }));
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
