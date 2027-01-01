import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditResource, AuditService } from '@common/audit/audit.service';
import { localDateString, zonedWallClockToUtc } from '@common/utils/store-timezone.util';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import type { LoyaltyEarnMode } from '../rules/loyalty-rules.types';
import type { LoyaltyActor } from '../settings/loyalty-actor';
import { isLoyaltyAvailable, LoyaltySettingsService } from '../settings/loyalty-settings.service';
import { LoyaltyCatalogService, storeCurrency } from './loyalty-catalog.service';
import {
  cleanRules,
  EXAMPLE_RULES,
  exampleDesign,
  invalidRule,
  type LoyaltyDesign,
  type LoyaltyProgramRules,
  loyaltyProgramState,
  type LoyaltyRewardType,
  missingRule,
  programConditions,
  rewardLabel,
  rewardProductName,
  sameEarnItems,
  sameReward,
  sameRules,
  unreadableDesign,
} from './program-rules';
import { keepsRewards } from './program-stores';
import { FINISHED_CARD_REWARD } from './reward-variant.guard';

type Tx = Prisma.TransactionClient;

const VERSION = { items: { orderBy: { id: 'asc' } }, store_items: { orderBy: { id: 'asc' } } } as const;
type Version = Prisma.loyalty_program_versionsGetPayload<{ include: typeof VERSION }>;
const PROGRAM = { current_version: { include: VERSION } } as const;
type Program = Prisma.loyalty_programsGetPayload<{ include: typeof PROGRAM }>;

export interface LoyaltyDesignInput extends LoyaltyDesign {
  name: string;
  card_title: string | null;
  icon: string;
}

/** Con qué productos cumple otra sede el mismo programa. */
export interface LoyaltyEquivalents {
  store_id: number;
  reward_product_id: number | null;
  reward_variant_id: number | null;
  earn_product_ids: number[];
}

export interface LoyaltyProgramCounts {
  /** Tarjetas entregadas. */
  cards: number;
  /** Las que ya llevan algún sello. */
  half_way: number;
  /** Premios ganados que todavía se pueden reclamar. */
  live_rewards: number;
}

const TRANSACTION = { maxWait: 15_000, timeout: 30_000 } as const;

/** Ya pasó su último día, aunque nadie haya activado otro. */
export const hasEnded = (program: { status: string; ends_at: Date | null }, now: Date): boolean =>
  program.status === 'ended' || (program.ends_at != null && program.ends_at <= now);

const failure = (code: 'LOYALTY_PROGRAM_STATE' | 'LOYALTY_RULES_INVALID' | 'LOYALTY_STORE_HAS_PROGRAM', message: string) =>
  new VendixHttpException(ErrorCodes[code], message);

export function rulesOf(version: Version): LoyaltyProgramRules {
  const number = (value: Prisma.Decimal | null) => (value == null ? null : Number(value));
  return cleanRules({
    earn_mode: version.earn_mode as LoyaltyEarnMode,
    min_purchase: Number(version.min_purchase),
    amount_per_stamp: number(version.amount_per_stamp),
    max_stamps_per_sale: version.max_stamps_per_sale,
    stamps_required: version.stamps_required,
    welcome_stamps: version.welcome_stamps,
    cooldown_minutes: version.cooldown_minutes,
    inactivity_months: version.inactivity_months,
    reward_type: version.reward_type as LoyaltyRewardType,
    reward_product_id: version.reward_product_id,
    reward_variant_id: version.reward_variant_id,
    reward_value: number(version.reward_value),
    reward_max_discount: number(version.reward_max_discount),
    claim_days: version.claim_days,
    on_complete: version.on_complete as LoyaltyProgramRules['on_complete'],
    terms_text: version.terms_text,
    earn_product_ids: version.items.flatMap((item) => item.product_id ?? []),
    earn_category_ids: version.items.flatMap((item) => item.category_id ?? []),
  });
}

const designOf = (program: Program) => ({
  name: program.name,
  card_title: program.card_title,
  bg_color: program.bg_color!,
  fg_color: program.fg_color!,
  accent_color: program.accent_color!,
  icon: program.icon ?? 'star',
});

/**
 * QUI-1492 — el programa de la tienda. Es de la sede que lo creó; las demás solo lo
 * comparten. Una sede tiene uno a la vez: el borrador no ocupa ese lugar hasta activarse.
 */
@Injectable()
export class LoyaltyProgramsService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly settings: LoyaltySettingsService,
    private readonly catalog: LoyaltyCatalogService,
    private readonly audit: AuditService,
  ) {}

  private get db(): Tx {
    return this.prisma.withoutScope() as unknown as Tx;
  }

  /** Con el interruptor de Vendix apagado no se ve ni se cambia nada. */
  async assertAvailable(store_id: number): Promise<void> {
    if (!isLoyaltyAvailable(await this.settings.switches(store_id))) {
      throw new VendixHttpException(ErrorCodes.LOYALTY_NOT_AVAILABLE);
    }
  }

  // ── Leer ───────────────────────────────────────────────────────────────────

  /** El programa que hoy vale en la tienda, propio o compartido, aunque ya haya terminado. */
  joined(store_id: number, tx: Tx = this.db): Promise<Program | null> {
    return tx.loyalty_programs.findFirst({
      where: { stores: { some: { store_id, active: true } } },
      include: PROGRAM,
    });
  }

  /**
   * Los que ya terminaron y soltaron la sede, del más reciente al más viejo: sus premios
   * siguen vigentes. Una sede que se retiró antes del final no los conserva.
   */
  async past(store_id: number): Promise<Array<{ id: number; name: string; ends_at: Date | null }>> {
    const rows = await this.db.loyalty_program_stores.findMany({
      where: { store_id, active: false },
      select: { active: true, left_at: true, program: { select: { id: true, name: true, ends_at: true } } },
      orderBy: { left_at: 'desc' },
    });
    // `leaveEndedProgram` anota como salida el último día del programa.
    return rows
      .filter((row) => keepsRewards(row, row.program.ends_at))
      .map(({ program }) => program);
  }

  private draftOf(store_id: number, tx: Tx): Promise<Program | null> {
    return tx.loyalty_programs.findFirst({
      where: { owner_store_id: store_id, status: 'draft' },
      include: PROGRAM,
      orderBy: { id: 'desc' },
    });
  }

  /** Lo que muestra la pantalla: el programa de hoy, o el borrador, o el ejemplo. */
  async overview(actor: LoyaltyActor, now = new Date()) {
    await this.assertAvailable(actor.store_id);
    const [store, joined, past] = await Promise.all([
      this.catalog.store(actor.store_id),
      this.joined(actor.store_id),
      this.past(actor.store_id),
    ]);
    const running = joined && !hasEnded(joined, now) ? joined : null;
    const program = running ?? (await this.draftOf(actor.store_id, this.db));
    const ended = await Promise.all(
      [...(joined && !running ? [joined] : []), ...past].map(async ({ id, name, ends_at }) => ({
        id, name, ends_at, live_rewards: await this.liveRewards(id, now),
      })),
    );
    return {
      store,
      program: program ? await this.view(program, actor, now) : null,
      /** La última que terminó; si le quedan premios a una más vieja, esa. */
      previous: ended.find(({ live_rewards }) => live_rewards > 0) ?? ended[0] ?? null,
      /** Hay tarjetas de programas que ya no ocupan la sede: se buscan aparte. */
      has_past_cards: past.length > 0,
      example: {
        design: {
          name: 'Tarjeta de fidelidad',
          card_title: null,
          icon: 'star',
          ...exampleDesign(store.brand_color),
        },
        rules: EXAMPLE_RULES,
      },
    };
  }

  async counts(program_id: number, now: Date): Promise<LoyaltyProgramCounts> {
    const open = { program_id, status: 'active' };
    const [cards, half_way, live_rewards] = await Promise.all([
      this.db.loyalty_accounts.count({ where: open }),
      this.db.loyalty_accounts.count({ where: { ...open, stamps_balance: { gt: 0 } } }),
      this.liveRewards(program_id, now),
    ]);
    return { cards, half_way, live_rewards };
  }

  private liveRewards(program_id: number, now: Date): Promise<number> {
    return this.db.loyalty_rewards.count({
      where: {
        account: { program_id },
        status: { in: ['available', 'reserved'] },
        OR: [{ expires_at: null }, { expires_at: { gt: now } }],
      },
    });
  }

  /**
   * Lo que gana una tarjeta empezada y cuánto cuesta: vale lo que se le prometió, con el
   * producto que entrega esta sede.
   */
  async rewardOfCard(store_id: number, card_id: number, now = new Date()) {
    const card = await this.db.loyalty_accounts.findFirst({
      where: { id: card_id, program: { stores: { some: { store_id } } } },
      select: {
        program: { select: { status: true, ends_at: true, owner_store_id: true } },
        cycle_version: { include: VERSION },
      },
    });
    if (!card) throw new VendixHttpException(ErrorCodes.LOYALTY_CARD_NOT_FOUND);
    const { program, cycle_version: version } = card;
    const own = version.store_items.find((item) => item.store_id === store_id && item.role === 'reward');
    const rules = rulesOf(version);
    const given =
      own && rules.reward_type === 'product'
        ? { ...rules, reward_product_id: own.product_id, reward_variant_id: own.variant_id }
        : rules;
    const [currency, product, variant, estimate] = await Promise.all([
      storeCurrency(this.db, store_id),
      given.reward_product_id
        ? this.db.products.findUnique({ where: { id: given.reward_product_id }, select: { name: true } })
        : null,
      given.reward_variant_id
        ? this.db.product_variants.findUnique({
            where: { id: given.reward_variant_id },
            select: { name: true, sku: true },
          })
        : null,
      this.catalog.estimate(own ? store_id : program.owner_store_id, given, now),
    ]);
    return {
      label: rewardLabel(given, rewardProductName(product, variant), currency),
      estimate,
      currency,
      ended: hasEnded(program, now),
    };
  }

  private async view(program: Program, actor: LoyaltyActor, now: Date) {
    const version = program.current_version!;
    const rules = rulesOf(version);
    const db = this.db;
    // Lo que se gana en la tienda que mira: su equivalente, como al entregar el premio.
    const equivalent =
      rules.reward_type === 'product'
        ? version.store_items.find((item) => item.store_id === actor.store_id && item.role === 'reward')
        : undefined;
    const reward_product_id = equivalent ? equivalent.product_id : rules.reward_product_id;
    const reward_variant_id = equivalent ? equivalent.variant_id : rules.reward_variant_id;
    const product_ids = [
      ...rules.earn_product_ids,
      ...version.store_items.map((item) => item.product_id),
      ...(rules.reward_product_id ? [rules.reward_product_id] : []),
    ];
    const [owner, currency, products, categories, variant, shared, counts] = await Promise.all([
      this.catalog.store(program.owner_store_id),
      storeCurrency(db, actor.store_id),
      db.products.findMany({
        where: { id: { in: product_ids } },
        select: { id: true, name: true, state: true, is_sellable: true },
      }),
      db.categories.findMany({ where: { id: { in: rules.earn_category_ids } }, select: { id: true, name: true } }),
      reward_variant_id
        ? db.product_variants.findUnique({
            where: { id: reward_variant_id },
            select: { id: true, name: true, sku: true },
          })
        : null,
      db.loyalty_program_stores.findMany({
        where: { program_id: program.id, active: true },
        select: { store_id: true, joined_at: true, store: { select: { name: true, is_active: true } } },
        orderBy: { joined_at: 'asc' },
      }),
      this.counts(program.id, now),
    ]);
    const named = new Map(products.map((product) => [product.id, product]));
    const option = (id: number | null) =>
      id == null
        ? null
        : {
            id,
            name: named.get(id)?.name ?? 'Producto eliminado',
            available: named.get(id)?.state === 'active' && named.get(id)?.is_sellable === true,
          };
    const reward = option(reward_product_id);
    const reward_name = rewardProductName(reward, variant);
    return {
      id: program.id,
      status: program.status,
      version: version.version,
      is_owner: program.owner_store_id === actor.store_id,
      owner_store_name: owner.name,
      starts_at: program.starts_at,
      ends_at: program.ends_at,
      /** Último día en la hora de la tienda dueña, listo para mostrar. */
      ends_on: program.ends_at && localDateString(program.ends_at, owner.timezone),
      design: designOf(program),
      rules,
      reward_label: rewardLabel(rules, reward_name, currency),
      reward_product: reward && { ...reward, variant_name: variant && (variant.name || variant.sku) },
      earn_products: rules.earn_product_ids.map((id) => option(id)!),
      earn_categories: categories,
      conditions: programConditions(rules, {
        reward_name,
        starts_at: program.starts_at,
        ends_at: program.ends_at,
        timezone: owner.timezone,
        currency,
      }),
      /** Lo que falta para activarla. */
      missing: missingRule(rules),
      counts,
      stores: shared.map((row) => {
        const items = version.store_items.filter((item) => item.store_id === row.store_id);
        const own = items.find((item) => item.role === 'reward');
        return {
          store_id: row.store_id,
          name: row.store.name,
          is_active: row.store.is_active,
          is_owner: row.store_id === program.owner_store_id,
          reward_product: own ? { ...option(own.product_id)!, variant_id: own.variant_id } : null,
          earn_products: items.filter((item) => item.role === 'earn').map((item) => option(item.product_id)!),
        };
      }),
    };
  }

  // ── Crear y cambiar ────────────────────────────────────────────────────────

  async create(
    actor: LoyaltyActor,
    input: { design: LoyaltyDesignInput; rules: LoyaltyProgramRules },
    now = new Date(),
  ) {
    await this.assertAvailable(actor.store_id);
    const rules = this.checked(input.rules);
    this.checkDesign(input.design);
    const id = await this.prisma.$transaction(async (tx: Tx) => {
      // Dos personas a la vez no dejan dos borradores.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`loyalty_program:${actor.store_id}`}))`;
      const running = await this.joined(actor.store_id, tx);
      if (running && !hasEnded(running, now)) throw failure('LOYALTY_STORE_HAS_PROGRAM', 'Esta tienda ya tiene una tarjeta de fidelidad.');
      if (await this.draftOf(actor.store_id, tx)) {
        throw failure('LOYALTY_PROGRAM_STATE', 'Ya hay una tarjeta en borrador. Vuelve a abrir la pantalla.');
      }
      await this.catalog.assertItems(tx, actor.store_id, rules);
      const program = await tx.loyalty_programs.create({
        data: {
          organization_id: actor.organization_id,
          owner_store_id: actor.store_id,
          ...this.designData(input.design),
          created_by: actor.user_id,
          updated_by: actor.user_id,
        },
      });
      const version = await tx.loyalty_program_versions.create({
        data: { program_id: program.id, version: 1, created_by: actor.user_id, ...this.versionData(rules) },
      });
      await tx.loyalty_programs.update({ where: { id: program.id }, data: { current_version_id: version.id } });
      return program.id;
    }, TRANSACTION);
    await this.log(actor, 'LOYALTY_PROGRAM_CREATED', id, { ...input.design, rules });
    return this.read(actor, id, now);
  }

  /**
   * El diseño se cambia para todos. Las reglas de un programa activo no se editan:
   * nace otra versión y las tarjetas ya entregadas terminan con la suya.
   */
  async update(
    actor: LoyaltyActor,
    program_id: number,
    input: {
      design?: LoyaltyDesignInput;
      rules?: LoyaltyProgramRules;
      equivalents?: LoyaltyEquivalents[];
    },
    now = new Date(),
    approved?: string,
  ) {
    await this.assertAvailable(actor.store_id);
    const rules = input.rules && this.checked(input.rules);
    if (input.design) this.checkDesign(input.design);
    for (const { store_id } of input.equivalents ?? []) await this.catalog.assertManages(actor, store_id);

    const versioned = await this.change(actor, program_id, now, async (tx, program) => {
      if (input.design) {
        await tx.loyalty_programs.update({
          where: { id: program.id },
          data: { ...this.designData(input.design), updated_by: actor.user_id },
        });
        await this.touchCards(tx, program.id);
      }
      const current = program.current_version!;
      const before = rulesOf(current);
      if (!rules || sameRules(before, rules)) return false;
      await this.catalog.assertItems(tx, actor.store_id, rules);

      if (program.status === 'draft') {
        await tx.loyalty_program_items.deleteMany({ where: { version_id: current.id } });
        await tx.loyalty_program_versions.update({
          where: { id: current.id },
          data: this.versionData(rules),
        });
        return false;
      }
      const missing = missingRule(rules);
      if (missing) throw failure('LOYALTY_RULES_INVALID', missing);
      const version = await tx.loyalty_program_versions.create({
        data: {
          program_id: program.id,
          version: current.version + 1,
          created_by: actor.user_id,
          ...this.versionData(rules),
        },
      });
      await this.carryStoreItems(tx, program, { before, after: rules, version_id: version.id }, input.equivalents ?? []);
      await tx.loyalty_programs.update({
        where: { id: program.id },
        data: { current_version_id: version.id, updated_by: actor.user_id },
      });
      // Un enlace sin confirmar muestra las reglas de hoy, no las de la tarjeta empezada.
      await this.touchCards(tx, program.id, { link_status: 'unconfirmed' });
      return true;
    }, approved);
    await this.log(actor, 'LOYALTY_PROGRAM_UPDATED', program_id, { ...input.design, rules, new_version: versioned });
    return this.read(actor, program_id, now);
  }

  // ── Activar, pausar y terminar ─────────────────────────────────────────────

  /**
   * Activa el borrador o reanuda la pausa. La fecha de fin anunciada no se toca.
   * La primera vez también enciende la fidelidad de la tienda.
   */
  async activate(actor: LoyaltyActor, program_id: number, accept_brand: boolean, now = new Date(), approved?: string) {
    await this.assertAvailable(actor.store_id);
    const from = await this.change(actor, program_id, now, async (tx, program) => {
      if (program.status === 'draft') {
        if (!accept_brand) {
          throw failure('LOYALTY_RULES_INVALID', 'Confirma que la marca y el logo son tuyos o que puedes usarlos.');
        }
        const rules = rulesOf(program.current_version!);
        const missing = missingRule(rules);
        if (missing) throw failure('LOYALTY_RULES_INVALID', missing);
        await this.catalog.assertItems(tx, actor.store_id, rules);
        await this.leaveEndedProgram(tx, actor.store_id, now);
        await tx.loyalty_program_stores.create({
          data: { program_id, store_id: actor.store_id, joined_by: actor.user_id, joined_at: now },
        });
      }
      await tx.loyalty_programs.update({
        where: { id: program_id },
        data: {
          status: 'active',
          starts_at: program.starts_at ?? now,
          ...(program.status === 'paused' ? { resumed_at: now } : {}),
          updated_by: actor.user_id,
        },
      });
      await this.touchCards(tx, program_id);
      return program.status;
    }, approved);
    if (from === 'draft') await this.settings.setEnabled(actor, true);
    await this.log(actor, 'LOYALTY_PROGRAM_ACTIVATED', program_id, { from, accept_brand });
    return this.read(actor, program_id, now);
  }

  async pause(actor: LoyaltyActor, program_id: number, now = new Date(), approved?: string) {
    await this.assertAvailable(actor.store_id);
    await this.change(actor, program_id, now, async (tx, program) => {
      if (program.status !== 'active') throw failure('LOYALTY_PROGRAM_STATE', 'Solo se puede pausar una tarjeta activa.');
      await tx.loyalty_programs.update({
        where: { id: program_id },
        data: { status: 'paused', paused_at: now, resumed_at: null, updated_by: actor.user_id },
      });
      await this.touchCards(tx, program_id);
    }, approved);
    await this.log(actor, 'LOYALTY_PROGRAM_PAUSED', program_id, { paused_at: now });
    return this.read(actor, program_id, now);
  }

  /**
   * Pone el último día para sumar sellos. Los premios ganados siguen hasta su fecha, y
   * el fin queda escrito en cada tarjeta (Ley 1480 de 2011, art. 33). Se puede mover.
   */
  async end(actor: LoyaltyActor, program_id: number, day: string, now = new Date()) {
    await this.assertAvailable(actor.store_id);
    const { timezone } = await this.catalog.store(actor.store_id);
    const [year, month, date] = day.split('-').map(Number);
    const ends_at = zonedWallClockToUtc(year, month, date, 23, 59, 59, 999, timezone);
    // Un día que no existe (31 de febrero) no vuelve igual.
    if (Number.isNaN(ends_at.getTime()) || localDateString(ends_at, timezone) !== day) {
      throw failure('LOYALTY_RULES_INVALID', 'Esa fecha no existe.');
    }
    if (day < localDateString(now, timezone)) {
      throw failure('LOYALTY_RULES_INVALID', 'La fecha de fin debe ser hoy o después.');
    }
    await this.change(actor, program_id, now, async (tx, program) => {
      if (program.status === 'draft') throw failure('LOYALTY_PROGRAM_STATE', 'Un borrador no se termina: todavía no hay tarjetas.');
      await tx.loyalty_programs.update({ where: { id: program_id }, data: { ends_at, updated_by: actor.user_id } });
      await this.touchCards(tx, program_id);
    });
    await this.log(actor, 'LOYALTY_PROGRAM_END_SET', program_id, { ends_at });
    return this.read(actor, program_id, now);
  }

  /** Quita una fecha de fin que no ha llegado. Una tarjeta en pausa sigue en pausa. */
  async clearEnd(actor: LoyaltyActor, program_id: number, now = new Date()) {
    await this.assertAvailable(actor.store_id);
    const before = await this.change(actor, program_id, now, async (tx, program) => {
      if (!program.ends_at) return null;
      await tx.loyalty_programs.update({
        where: { id: program_id },
        data: { ends_at: null, updated_by: actor.user_id },
      });
      await this.touchCards(tx, program_id);
      return program.ends_at;
    });
    if (before) await this.log(actor, 'LOYALTY_PROGRAM_END_CLEARED', program_id, { ends_at: null, before });
    return this.read(actor, program_id, now);
  }

  // ── Sedes ──────────────────────────────────────────────────────────────────

  /** Las otras sedes de la organización y por qué alguna no se puede agregar. */
  async candidates(actor: LoyaltyActor, program_id: number, now = new Date()) {
    await this.assertAvailable(actor.store_id);
    const older = await this.olderCards(await this.owned(this.db, actor, program_id));
    const stores = await this.db.stores.findMany({
      where: { organization_id: actor.organization_id, is_active: true, id: { not: actor.store_id } },
      select: {
        id: true,
        name: true,
        loyalty_program_stores: {
          where: { active: true },
          select: { program_id: true, program: { select: { status: true, ends_at: true } } },
        },
      },
      orderBy: { name: 'asc' },
    });
    const rows = await Promise.all(
      stores.map(async (store) => {
        const [here] = store.loyalty_program_stores;
        if (here?.program_id === program_id) return null;
        const blocked = here && !hasEnded(here.program, now)
          ? 'has_program'
          : !(await this.catalog.canManage(actor, store.id))
            ? 'no_permission'
            : !isLoyaltyAvailable(await this.settings.switches(store.id))
              ? 'not_available'
              : null;
        const older_cards = older
          .filter(({ uncovered }) => uncovered(store.id))
          .reduce((sum, { cards }) => sum + cards, 0);
        return { store_id: store.id, name: store.name, blocked, older_cards };
      }),
    );
    return rows.filter((row) => row != null);
  }

  /**
   * Tarjetas empezadas con otro premio u otros productos que los de hoy. `share` solo pide
   * los equivalentes de hoy: en una sede sin los de antes, esas usan los de la dueña.
   */
  private async olderCards(program: Program) {
    const current = rulesOf(program.current_version!);
    const [versions, accounts] = await Promise.all([
      this.db.loyalty_program_versions.findMany({
        where: { program_id: program.id, id: { not: program.current_version!.id } },
        include: VERSION,
      }),
      this.db.loyalty_accounts.groupBy({
        by: ['cycle_version_id'],
        where: { program_id: program.id, status: 'active', rewards: { none: FINISHED_CARD_REWARD } },
        _count: { _all: true },
      }),
    ]);
    return versions.map((version) => {
      const rules = rulesOf(version);
      const roles = [
        ...(rules.reward_type === 'product' && !sameReward(rules, current) ? ['reward'] : []),
        ...(rules.earn_mode === 'product' && !sameEarnItems(rules, current) ? ['earn'] : []),
      ];
      return {
        cards: accounts.find((row) => row.cycle_version_id === version.id)?._count._all ?? 0,
        uncovered: (store_id: number) =>
          roles.some((role) => !version.store_items.some((item) => item.store_id === store_id && item.role === role)),
      };
    });
  }

  /** Agrega una sede, o cambia sus productos equivalentes. */
  async share(actor: LoyaltyActor, program_id: number, input: LoyaltyEquivalents, now = new Date()) {
    await this.assertAvailable(actor.store_id);
    const { store_id } = input;
    if (store_id === actor.store_id) throw failure('LOYALTY_STORE_HAS_PROGRAM', 'Esta tienda ya tiene la tarjeta.');
    await this.catalog.assertManages(actor, store_id);
    await this.assertAvailable(store_id);

    const added = await this.change(actor, program_id, now, async (tx, program) => {
      if (program.status === 'draft') throw failure('LOYALTY_PROGRAM_STATE', 'Activa la tarjeta antes de compartirla.');
      await this.leaveEndedProgram(tx, store_id, now);
      const taken = await tx.loyalty_program_stores.findFirst({ where: { store_id, active: true } });
      if (taken && taken.program_id !== program_id) {
        throw failure('LOYALTY_STORE_HAS_PROGRAM', 'Esa tienda ya tiene otra tarjeta de fidelidad.');
      }
      if (!taken) {
        const joined = { active: true, joined_by: actor.user_id, joined_at: now, left_at: null };
        await tx.loyalty_program_stores.upsert({
          where: { program_id_store_id: { program_id, store_id } },
          create: { program_id, store_id, ...joined },
          update: joined,
        });
      }
      const current = rulesOf(program.current_version!);
      const rows = await this.equivalentRows(tx, current, input);
      // Quien viene con una tarjeta empezada antes también compra y reclama en esta sede.
      const versions = await tx.loyalty_program_versions.findMany({ where: { program_id }, include: VERSION });
      for (const version of versions) {
        const rules = rulesOf(version);
        for (const [role, same] of [
          ['reward', sameReward(rules, current)],
          ['earn', sameEarnItems(rules, current)],
        ] as const) {
          if (!same) continue;
          await tx.loyalty_program_store_items.deleteMany({ where: { version_id: version.id, store_id, role } });
          await tx.loyalty_program_store_items.createMany({
            data: rows.filter((row) => row.role === role).map((row) => ({ ...row, version_id: version.id })),
          });
        }
      }
      // El pase dice el producto de la sede donde se activó.
      await this.touchCards(tx, program_id, { store_id });
      return !taken;
    });
    if (added) await this.settings.setEnabled({ ...actor, store_id }, true);
    await this.log(actor, 'LOYALTY_PROGRAM_SHARED', program_id, { ...input });
    return this.read(actor, program_id, now);
  }

  /** La sede deja de sumar sellos; los premios ya ganados se reclaman en las demás. */
  async unshare(actor: LoyaltyActor, program_id: number, store_id: number, now = new Date()) {
    await this.assertAvailable(actor.store_id);
    if (store_id === actor.store_id) {
      throw failure('LOYALTY_PROGRAM_STATE', 'La tienda que creó la tarjeta no se puede quitar.');
    }
    await this.catalog.assertManages(actor, store_id, true);
    await this.change(actor, program_id, now, async (tx) => {
      const { count } = await tx.loyalty_program_stores.updateMany({
        where: { program_id, store_id, active: true },
        data: { active: false, left_at: now },
      });
      if (count === 0) throw failure('LOYALTY_PROGRAM_STATE', 'Esa tienda ya no tiene esta tarjeta.');
    });
    await this.log(actor, 'LOYALTY_PROGRAM_UNSHARED', program_id, { store_id });
    return this.read(actor, program_id, now);
  }

  // ── Piezas ─────────────────────────────────────────────────────────────────

  private async read(actor: LoyaltyActor, program_id: number, now: Date) {
    const program = await this.db.loyalty_programs.findUniqueOrThrow({ where: { id: program_id }, include: PROGRAM });
    return this.view(program, actor, now);
  }

  /** Solo la dueña lo cambia; una sede que lo comparte lo ve. */
  private async owned(tx: Tx, actor: LoyaltyActor, program_id: number): Promise<Program> {
    const program = await tx.loyalty_programs.findFirst({
      where: { id: program_id, organization_id: actor.organization_id },
      include: PROGRAM,
    });
    if (!program?.current_version) throw new VendixHttpException(ErrorCodes.LOYALTY_PROGRAM_NOT_FOUND);
    if (program.owner_store_id !== actor.store_id) {
      const shares = await tx.loyalty_program_stores.count({ where: { program_id, store_id: actor.store_id } });
      throw new VendixHttpException(
        shares > 0 ? ErrorCodes.LOYALTY_PROGRAM_NOT_OWNER : ErrorCodes.LOYALTY_PROGRAM_NOT_FOUND,
      );
    }
    return program;
  }

  /**
   * Un cambio a la vez por programa, y nunca sobre uno que ya terminó. Con `approved`
   * (`loyaltyProgramState`), tampoco si ya no es el que la persona vio al aprobarlo.
   */
  private change<T>(
    actor: LoyaltyActor,
    program_id: number,
    now: Date,
    work: (tx: Tx, program: Program) => Promise<T>,
    approved?: string,
  ): Promise<T> {
    return this.prisma
      .$transaction(async (tx: Tx) => {
        await tx.$queryRaw`SELECT id FROM loyalty_programs WHERE id = ${program_id} FOR NO KEY UPDATE`;
        const program = await this.owned(tx, actor, program_id);
        if (hasEnded(program, now)) throw failure('LOYALTY_PROGRAM_STATE', 'Este programa ya terminó. Crea uno nuevo.');
        if (approved != null && approved !== this.stateOf(program)) {
          throw failure('LOYALTY_PROGRAM_STATE', 'La tarjeta cambió después de la vista previa, así que no se aplicó nada.');
        }
        return work(tx, program);
      }, TRANSACTION)
      .catch((error: unknown) => {
        // Dos programas activos en la misma sede: lo impide la base.
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
          throw failure('LOYALTY_STORE_HAS_PROGRAM', 'Esa tienda ya tiene una tarjeta de fidelidad.');
        }
        throw error;
      });
  }

  private stateOf(program: Program): string {
    const version = program.current_version!;
    return loyaltyProgramState({
      id: program.id,
      status: program.status,
      version: version.version,
      ends_at: program.ends_at,
      design: designOf(program),
      rules: rulesOf(version),
    });
  }

  /** El que ya terminó suelta la sede para el nuevo. Sus premios siguen vigentes. */
  private async leaveEndedProgram(tx: Tx, store_id: number, now: Date): Promise<void> {
    const joined = await this.joined(store_id, tx);
    if (!joined || !hasEnded(joined, now)) return;
    await tx.loyalty_program_stores.updateMany({
      where: { program_id: joined.id, store_id, active: true },
      data: { active: false, left_at: joined.ends_at ?? now },
    });
    if (joined.owner_store_id === store_id) {
      await tx.loyalty_programs.updateMany({
        where: { id: joined.id, status: { not: 'ended' } },
        data: { status: 'ended' },
      });
    }
  }

  /** La tarjeta guardada en el celular se vuelve a pintar. */
  private async touchCards(
    tx: Tx,
    program_id: number,
    only: Pick<Prisma.loyalty_cardsWhereInput, 'store_id' | 'link_status'> = {},
  ): Promise<void> {
    await tx.loyalty_passes.updateMany({
      where: { card: { ...only, account: { program_id } }, status: { in: ['created', 'installed'] } },
      data: { content_version: { increment: 1 } },
    });
  }

  /**
   * Los productos de las otras sedes pasan a la versión nueva si esa parte no cambió;
   * si cambió, cada sede necesita escoger los suyos. A una desactivada no se le piden:
   * los escoge si vuelve.
   */
  private async carryStoreItems(
    tx: Tx,
    program: Program,
    { before, after, version_id }: { before: LoyaltyProgramRules; after: LoyaltyProgramRules; version_id: number },
    equivalents: LoyaltyEquivalents[],
  ): Promise<void> {
    const shared = await tx.loyalty_program_stores.findMany({
      where: { program_id: program.id, active: true, store_id: { not: program.owner_store_id } },
      select: { store_id: true, store: { select: { name: true, is_active: true } } },
    });
    const keeps = { reward: sameReward(before, after), earn: sameEarnItems(before, after) };
    for (const { store_id, store } of shared) {
      const old = program.current_version!.store_items.filter((item) => item.store_id === store_id);
      if (!store.is_active) {
        await tx.loyalty_program_store_items.createMany({
          data: old
            .filter(({ role }) => (role === 'reward' ? keeps.reward : keeps.earn))
            .map(({ role, product_id, variant_id }) => ({ version_id, store_id, role, product_id, variant_id })),
        });
        continue;
      }
      const chosen = equivalents.find((item) => item.store_id === store_id);
      const kept = {
        reward: old.find((item) => item.role === 'reward'),
        earn: old.filter((item) => item.role === 'earn').map((item) => item.product_id),
      };
      const rows = await this.equivalentRows(
        tx,
        after,
        {
          store_id,
          reward_product_id: chosen?.reward_product_id ?? (keeps.reward ? (kept.reward?.product_id ?? null) : null),
          reward_variant_id: chosen?.reward_product_id
            ? chosen.reward_variant_id
            : keeps.reward
              ? (kept.reward?.variant_id ?? null)
              : null,
          earn_product_ids: chosen?.earn_product_ids.length ? chosen.earn_product_ids : keeps.earn ? kept.earn : [],
        },
        // Lo que ya estaba no se vuelve a exigir: un producto apagado no bloquea otro cambio.
        chosen != null,
        store.name,
      );
      await tx.loyalty_program_store_items.createMany({ data: rows.map((row) => ({ ...row, version_id })) });
    }
  }

  /** Los productos son de cada tienda: otra sede cumple el programa con los suyos. */
  private async equivalentRows(
    tx: Tx,
    rules: LoyaltyProgramRules,
    input: LoyaltyEquivalents,
    check = true,
    store_name = 'esa tienda',
  ) {
    const needs = { reward: rules.reward_type === 'product', earn: rules.earn_mode === 'product' };
    const reward_product_id = needs.reward ? input.reward_product_id : null;
    const earn_product_ids = needs.earn ? [...new Set(input.earn_product_ids)] : [];
    if ((needs.reward && !reward_product_id) || (needs.earn && !earn_product_ids.length)) {
      throw new VendixHttpException(
        ErrorCodes.LOYALTY_STORE_ITEMS_MISSING,
        needs.reward && !reward_product_id
          ? `Escoge el producto que se gana en ${store_name}.`
          : `Escoge los productos que suman sello en ${store_name}.`,
        { store_ids: [input.store_id] },
      );
    }
    const reward_variant_id = reward_product_id ? input.reward_variant_id : null;
    if (check) {
      await this.catalog.assertItems(tx, input.store_id, {
        reward_product_id, reward_variant_id, earn_product_ids, earn_category_ids: [],
      });
    }
    const { store_id } = input;
    return [
      ...(reward_product_id
        ? [{ store_id, role: 'reward', product_id: reward_product_id, variant_id: reward_variant_id }]
        : []),
      ...earn_product_ids.map((product_id) => ({ store_id, role: 'earn', product_id, variant_id: null })),
    ];
  }

  private checked(input: LoyaltyProgramRules): LoyaltyProgramRules {
    const rules = cleanRules(input);
    const invalid = invalidRule(rules);
    if (invalid) throw failure('LOYALTY_RULES_INVALID', invalid);
    return rules;
  }

  private checkDesign(design: LoyaltyDesignInput): void {
    const unreadable = unreadableDesign(design);
    if (unreadable) throw failure('LOYALTY_RULES_INVALID', unreadable);
  }

  private designData(design: LoyaltyDesignInput) {
    return {
      name: design.name,
      card_title: design.card_title || null,
      bg_color: design.bg_color.toUpperCase(),
      fg_color: design.fg_color.toUpperCase(),
      accent_color: design.accent_color.toUpperCase(),
      icon: design.icon,
    };
  }

  private versionData({ earn_product_ids, earn_category_ids, ...rules }: LoyaltyProgramRules) {
    return {
      ...rules,
      items: {
        create: [
          ...earn_product_ids.map((product_id) => ({ product_id })),
          ...earn_category_ids.map((category_id) => ({ category_id })),
        ],
      },
    };
  }

  private log(actor: LoyaltyActor, action: string, program_id: number, newValues: Record<string, unknown>) {
    return this.audit.log({
      userId: actor.user_id,
      storeId: actor.store_id,
      organizationId: actor.organization_id,
      action,
      resource: AuditResource.SETTINGS,
      resourceId: program_id,
      newValues,
    });
  }
}
