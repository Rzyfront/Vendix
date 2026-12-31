import { randomUUID } from 'node:crypto';
import { RequestContextService } from '@common/context/request-context.service';
import { localDateString, localTimeString } from '@common/utils/store-timezone.util';
import { formatMoney } from '../../../domains/store/documents/templates/template-tokens';
import type { LoyaltyCustomersService } from '../../../domains/store/loyalty/cards/loyalty-customers.service';
import {
  LOYALTY_CARD_FILTERS,
  LOYALTY_ICONS,
  SaveLoyaltyProgramDto,
} from '../../../domains/store/loyalty/dto/loyalty-program.dto';
import { LoyaltyResultsQueryDto } from '../../../domains/store/loyalty/dto/loyalty-results.dto';
import {
  LOYALTY_ADJUST_PERMISSION,
  LOYALTY_MANAGE_PERMISSION,
  LOYALTY_MAX_ADJUSTMENT,
  LOYALTY_MIN_REASON,
  LOYALTY_READ_PERMISSION,
} from '../../../domains/store/loyalty/loyalty.constants';
import type { LoyaltyCatalogService } from '../../../domains/store/loyalty/programs/loyalty-catalog.service';
import type { LoyaltyProgramsService } from '../../../domains/store/loyalty/programs/loyalty-programs.service';
import {
  cleanRules,
  exampleDesign,
  invalidRule,
  type LoyaltyProgramRules,
  loyaltyProgramState,
  missingRule,
  rewardLabel,
  sameEarnItems,
  sameReward,
  sameRules,
  unreadableDesign,
  waiting,
} from '../../../domains/store/loyalty/programs/program-rules';
import type { LoyaltyResultsService } from '../../../domains/store/loyalty/results/loyalty-results.service';
import type { LoyaltyReason } from '../../../domains/store/loyalty/rules/loyalty-rules.types';
import type { LoyaltyOrderResult, LoyaltySalesService } from '../../../domains/store/loyalty/sales/loyalty-sales.service';
import type { LoyaltyActor } from '../../../domains/store/loyalty/settings/loyalty-actor';
import type { LoyaltyStoreSettingsService } from '../../../domains/store/loyalty/settings/loyalty-store-settings.service';
import type { RegisteredTool, ToolExecutionContext, ToolPreview } from '../interfaces/tool.interface';
import { approvedState } from './bulk-write.helpers';
import {
  concealPreview,
  LOYALTY_SCREEN,
  LOYALTY_TOOL_DOMAIN,
  loyaltyAnswer,
  loyaltyPreviewError,
  loyaltyPreviewFailure,
  loyaltyReadFailure,
  loyaltyRefusal,
  loyaltyWriteFailure,
  plural,
  rewardCostText,
} from './loyalty-tools.shared';
import { readBack } from './read-back';
import { cleanString, toPositiveInt, toValidatedDto } from './tool-write-helpers';

export interface LoyaltyToolDeps {
  programs: LoyaltyProgramsService;
  catalog: LoyaltyCatalogService;
  storeSettings: LoyaltyStoreSettingsService;
  customers: LoyaltyCustomersService;
  sales: LoyaltySalesService;
  results: LoyaltyResultsService;
}

type Args = Record<string, any>;
type Overview = Awaited<ReturnType<LoyaltyProgramsService['overview']>>;
type Program = NonNullable<Overview['program']>;
type Design = Program['design'];
type Change = ToolPreview['changes'][number];

const PROGRAM_CARD = 'Tarjeta de fidelidad';
const LIST_DEFAULT = 10;
const LIST_MAX = 25;
const MOVES_SHOWN = 10;
const NAMES_SHOWN = 10;
const MOVED =
  'La tarjeta cambió después de la vista previa, así que no se aplicó nada. Míralo con get_loyalty_program y proponlo de nuevo.';

const STATUS: Record<string, string> = {
  draft: 'Borrador',
  active: 'Activa',
  paused: 'En pausa',
  ended: 'Terminada',
};
const MOVE: Record<string, string> = {
  purchase: 'Compra',
  welcome: 'Sello de regalo',
  reversal: 'Devolución',
  manual: 'Ajuste a mano',
};
const ICON: Record<(typeof LOYALTY_ICONS)[number], string> = {
  star: 'Estrella',
  heart: 'Corazón',
  coffee: 'Café',
  utensils: 'Cubiertos',
  gift: 'Regalo',
  scissors: 'Tijeras',
  'shopping-bag': 'Bolsa de compras',
};

const DESIGN_FIELDS = ['name', 'card_title', 'bg_color', 'fg_color', 'accent_color', 'icon'] as const;
const RULE_FIELDS = [
  'earn_mode',
  'min_purchase',
  'amount_per_stamp',
  'max_stamps_per_sale',
  'stamps_required',
  'welcome_stamps',
  'cooldown_minutes',
  'inactivity_months',
  'reward_type',
  'reward_product_id',
  'reward_variant_id',
  'reward_value',
  'reward_max_discount',
  'claim_days',
  'on_complete',
  'terms_text',
  'earn_product_ids',
  'earn_category_ids',
] as const satisfies ReadonlyArray<keyof LoyaltyProgramRules>;
/** Un 0 o un texto vacío quita el dato. */
const CLEARED_BY_ZERO = new Set<string>(['inactivity_months', 'reward_max_discount']);
const CLEARED_BY_EMPTY = new Set<string>(['terms_text', 'card_title']);

/** Los topes de `LoyaltyRulesDto`, dichos en español antes de llegar a él. */
const RANGES: Record<string, [string, number, number]> = {
  stamps_required: ['Los sellos para ganar el premio', 3, 20],
  welcome_stamps: ['Los sellos de regalo', 0, 3],
  max_stamps_per_sale: ['Los sellos por compra', 1, 20],
  cooldown_minutes: ['Los minutos entre un sello y otro', 0, 43_200],
  inactivity_months: ['Los meses sin comprar', 1, 60],
  claim_days: ['Los días para reclamar el premio', 1, 365],
};

/** Las herramientas corren sin guardas: quien pide sale del contexto del turno. */
function actorOf(context: ToolExecutionContext): LoyaltyActor | null {
  const { user_id, store_id, organization_id } = context;
  if (!user_id || !store_id || !organization_id) return null;
  return {
    user_id,
    store_id,
    organization_id,
    is_super_admin: RequestContextService.getContext()?.is_super_admin ?? false,
  };
}
const NO_STORE = 'Entra a una tienda: la tarjeta de fidelidad se maneja en cada una.';

/** Lo que mostró la vista previa. El servicio lo vuelve a comparar al guardar. */
const programState = (program: Program | null): string => (program ? loyaltyProgramState(program) : 'sin tarjeta');

const moved = (args: Args, current: string): boolean => {
  const approved = approvedState<{ program: string }>(args);
  return approved != null && approved.program !== current;
};

const names = (list: string[]): string | null =>
  list.length
    ? list.slice(0, NAMES_SHOWN).join(', ') + (list.length > NAMES_SHOWN ? ` y ${list.length - NAMES_SHOWN} más` : '')
    : null;

function earnText(rules: LoyaltyProgramRules, currency: string): string {
  if (rules.earn_mode === 'purchase') return 'Un sello por compra';
  if (rules.earn_mode === 'product') return 'Un sello por cada producto participante';
  return rules.amount_per_stamp
    ? `Un sello por cada ${formatMoney(rules.amount_per_stamp, currency)}`
    : 'Un sello por cada cierto valor';
}

interface Described {
  rules: LoyaltyProgramRules;
  reward: string;
  earn_products: string[];
  earn_categories: string[];
}

/** Cada regla como la lee una persona, con el nombre del campo. */
function ruleRows({ rules, reward, earn_products, earn_categories }: Described, currency: string) {
  const row = (field: string, label: string, value: string | null) => ({ field, label, value });
  return [
    row('earn_mode', 'Cómo se gana un sello', earnText(rules, currency)),
    row('earn_product_ids', 'Productos que suman sello', names(earn_products)),
    row('earn_category_ids', 'Categorías que suman sello', names(earn_categories)),
    row('min_purchase', 'Compra mínima', rules.min_purchase ? formatMoney(rules.min_purchase, currency) : 'Sin mínimo'),
    row('max_stamps_per_sale', 'Máximo por compra', plural(rules.max_stamps_per_sale, 'sello', 'sellos')),
    row('stamps_required', 'Sellos para el premio', String(rules.stamps_required)),
    row('welcome_stamps', 'Sellos de regalo al empezar', String(rules.welcome_stamps)),
    row('reward', 'Premio', missingRule(rules) && !rules.reward_product_id && !rules.reward_value ? 'Falta escogerlo' : reward),
    row(
      'claim_days',
      'Tiempo para reclamar el premio',
      rules.reward_type === 'store_credit' ? 'El saldo a favor no vence' : plural(rules.claim_days, 'día', 'días'),
    ),
    row('cooldown_minutes', 'Espera entre sellos', rules.cooldown_minutes ? waiting(rules.cooldown_minutes) : 'Sin espera'),
    row(
      'inactivity_months',
      'Los sellos vencen',
      rules.inactivity_months ? `Tras ${plural(rules.inactivity_months, 'mes', 'meses')} sin comprar` : 'No vencen',
    ),
    row('on_complete', 'Al completar la tarjeta', rules.on_complete === 'stop' ? 'Termina para esa persona' : 'Empieza otra'),
    row('terms_text', 'Otras condiciones', rules.terms_text),
  ];
}

const designRows = (design: Design) => [
  { field: 'name', label: 'Nombre', value: design.name },
  { field: 'card_title', label: 'Título de la tarjeta', value: design.card_title || PROGRAM_CARD },
  { field: 'bg_color', label: 'Color de fondo', value: design.bg_color },
  { field: 'fg_color', label: 'Color del texto', value: design.fg_color },
  { field: 'accent_color', label: 'Color de los sellos', value: design.accent_color },
  { field: 'icon', label: 'Dibujo del sello', value: ICON[design.icon as keyof typeof ICON] ?? design.icon },
];

type Row = { field: string; label: string; value: string | null };
const changedRows = (before: Row[] | null, after: Row[]): Change[] =>
  after.flatMap(({ field, label, value }, at) => {
    const from = before?.[at].value ?? null;
    return from === value ? [] : [{ field, label, from, to: value ?? 'Ninguno' }];
  });

const costRow = (to: string): Change => ({ field: 'reward_cost', label: 'Costo estimado', from: null, to });

function programView(program: Program) {
  return {
    status: program.status,
    status_label: STATUS[program.status] ?? program.status,
    is_owner: program.is_owner,
    owner_store_name: program.owner_store_name,
    ends_on: program.ends_on,
    design: program.design,
    rules: program.rules,
    reward: program.reward_label,
    earn_products: program.earn_products.map(({ id, name, available }) => ({ id, name, available })),
    earn_categories: program.earn_categories,
    conditions: program.conditions,
    missing: program.missing,
    counts: program.counts,
    stores: program.stores.map(({ name, is_active, is_owner }) => ({ name, is_active, is_owner })),
  };
}

/** Lo que quedó guardado, para la respuesta de una escritura. */
const savedProgram = ({ program }: Overview) =>
  program && {
    estado: STATUS[program.status] ?? program.status,
    nombre: program.design.name,
    premio: program.reward_label,
    condiciones: program.conditions,
    falta_para_activar: program.missing,
    termina_el: program.ends_on,
  };

/** Por qué una venta no dio sello, con las cifras de esa tienda. */
export function reasonText(
  reason: LoyaltyReason,
  facts: LoyaltyOrderResult['reason_facts'],
  about: { currency: string; timezone: string },
): string {
  const money = (amount: number) => formatMoney(amount, about.currency);
  switch (reason) {
    case 'no_program':
      return 'La tienda no tenía una tarjeta de fidelidad.';
    case 'no_customer':
      return 'La venta no tiene cliente.';
    case 'no_card':
      return 'El cliente no tiene la tarjeta de fidelidad.';
    case 'program_inactive':
      return 'La tarjeta de fidelidad estaba en pausa o ya había terminado.';
    case 'before_program':
      return 'La compra es anterior a la tarjeta de fidelidad.';
    case 'before_card':
      return 'La compra es anterior a la tarjeta de este cliente.';
    case 'card_blocked':
      return 'La tarjeta de este cliente está bloqueada.';
    case 'sale_void':
      return 'La venta está en borrador, cancelada o reembolsada.';
    case 'not_paid':
      return 'La venta no está pagada del todo.';
    case 'zero_sale':
      return 'La venta quedó en cero.';
    case 'below_minimum':
      return facts ? `La compra es menor a ${money(facts.min_purchase)}.` : 'La compra no llega al mínimo.';
    case 'below_amount':
      return facts?.amount_per_stamp
        ? `La compra no llega a ${money(facts.amount_per_stamp)}, lo que vale un sello.`
        : 'La compra no alcanza para un sello.';
    case 'no_products':
      return 'La venta no lleva productos que den sello.';
    case 'cooldown':
      return facts?.last_stamp_at
        ? `El cliente ya había sumado un sello el ${localDateString(facts.last_stamp_at, about.timezone)} a las ${localTimeString(facts.last_stamp_at, about.timezone).slice(0, 5)} y no había pasado el tiempo de espera.`
        : 'No había pasado el tiempo de espera desde el sello anterior.';
    case 'card_full':
      return 'La tarjeta de este cliente ya está completa.';
  }
}

export function createLoyaltyTools(deps: LoyaltyToolDeps): RegisteredTool[] {
  const { programs, catalog, storeSettings, customers, sales, results } = deps;

  const reads =
    (run: (args: Args, actor: LoyaltyActor) => Promise<string>): RegisteredTool['handler'] =>
    async (args, context) => {
      const actor = actorOf(context);
      if (!actor) return loyaltyRefusal(NO_STORE);
      try {
        return await run(args ?? {}, actor);
      } catch (error) {
        return loyaltyReadFailure(error);
      }
    };

  const writes =
    (run: (args: Args, actor: LoyaltyActor) => Promise<string>): RegisteredTool['handler'] =>
    async (args, context) => {
      const actor = actorOf(context);
      if (!actor) return loyaltyRefusal(NO_STORE);
      try {
        return await run(args ?? {}, actor);
      } catch (error) {
        return loyaltyWriteFailure(error);
      }
    };

  const previews =
    (
      target: string,
      run: (args: Args, actor: LoyaltyActor) => Promise<ToolPreview>,
    ): NonNullable<RegisteredTool['preview']> =>
    async (args, context) => {
      const actor = actorOf(context);
      if (!actor) return loyaltyPreviewError(target, NO_STORE);
      try {
        const { approvedState: state, ...shown } = await run(args ?? {}, actor);
        return { ...concealPreview(shown), ...(state && { approvedState: state }) };
      } catch (error) {
        return loyaltyPreviewFailure(target, error);
      }
    };

  const reread = (actor: LoyaltyActor) =>
    readBack(
      async () => {
        const fresh = await programs.overview(actor);
        return fresh.program ? fresh : null;
      },
      savedProgram,
      'get_loyalty_program',
    );

  // ── Consultas ──────────────────────────────────────────────────────────────

  const getProgram: RegisteredTool = {
    name: 'get_loyalty_program',
    version: '1',
    domain: LOYALTY_TOOL_DOMAIN,
    description:
      'Muestra cómo está configurada la tarjeta de sellos de la tienda: estado, reglas, premio, colores, condiciones, sedes y dónde se ofrece. Úsala para «¿cómo funciona mi tarjeta de fidelidad?» y antes de proponer un cambio en ella. No la uses para cifras de un periodo (get_loyalty_results) ni para la tarjeta de un cliente (find_loyalty_card). No tiene requisitos. Devuelve el programa vigente o el borrador, lo que falta para activarlo, cuántas tarjetas y premios vivos hay, y un ejemplo para empezar si todavía no hay ninguno.',
    parameters: { type: 'object', properties: {} },
    requiredPermissions: [LOYALTY_READ_PERMISSION],
    readOnly: true,
    discovery: {
      synonyms: ['tarjeta de fidelidad', 'programa de sellos', 'reglas de la tarjeta', 'configuración de fidelidad'],
    },
    handler: reads(async (_args, actor) => {
      const [overview, settings] = await Promise.all([programs.overview(actor), storeSettings.read(actor.store_id)]);
      const { store, program, previous, example } = overview;
      return loyaltyAnswer({
        summary: program
          ? `«${program.design.name}»: ${(STATUS[program.status] ?? program.status).toLowerCase()}.`
          : 'La tienda todavía no tiene una tarjeta de fidelidad.',
        store: store.name,
        enabled_in_store: settings.enabled,
        offered: {
          store_qr: settings.offer_on_store_qr,
          after_checkout: settings.offer_after_checkout,
          own_qr: settings.offer_own_qr,
          reward_requires_card: settings.redeem_requires_card,
          own_qr_outdated: settings.own_qr.outdated,
        },
        program: program && programView(program),
        previous: previous && {
          name: previous.name,
          ended_on: previous.ends_at && localDateString(previous.ends_at, store.timezone),
          live_rewards: previous.live_rewards,
        },
        ...(program ? {} : { example }),
        screen: LOYALTY_SCREEN,
      });
    }),
  };

  const getResults: RegisteredTool = {
    name: 'get_loyalty_results',
    version: '1',
    domain: LOYALTY_TOOL_DOMAIN,
    description:
      'Resume los resultados de la tarjeta de sellos en un periodo: tarjetas activas, premios entregados y su costo real, clientes que volvieron, ventas con tarjeta y campañas. Úsala para «¿me está sirviendo la tarjeta de fidelidad?» o «¿cuánto me costaron los premios?». No la uses para las ventas generales (get_sales_report) ni para las reglas (get_loyalty_program). Requiere date_from y date_to. Devuelve totales, sin nombres de clientes ni de cajeros: ese detalle está en Marketing › Fidelidad › Resultados.',
    parameters: {
      type: 'object',
      properties: {
        date_from: { type: 'string', description: 'Primer día, AAAA-MM-DD.' },
        date_to: { type: 'string', description: 'Último día, incluido, AAAA-MM-DD.' },
      },
      required: ['date_from', 'date_to'],
    },
    requiredPermissions: [LOYALTY_ADJUST_PERMISSION],
    readOnly: true,
    discovery: {
      synonyms: ['resultados de la fidelidad', 'costo de los premios', 'clientes que volvieron', 'premios entregados'],
    },
    handler: reads(async ({ date_from, date_to }, actor) => {
      const query = toValidatedDto(LoyaltyResultsQueryDto, { date_from, date_to });
      if (!query.ok) {
        return loyaltyRefusal(
          'Las fechas van como AAAA-MM-DD y la primera no puede ser posterior a la última.',
          'Corrige date_from y date_to y vuelve a consultar.',
        );
      }
      const found = await results.read(actor.store_id, query.dto);
      return loyaltyAnswer({
        range: found.range,
        currency: found.currency,
        ...(found.has_data
          ? { summary: found.summary, campaigns: found.campaigns, unusual_movements: found.unusual.length }
          : { note: 'En ese periodo la tienda todavía no tenía tarjeta de fidelidad: no hay cifras, ni siquiera en cero.' }),
        screen: `${LOYALTY_SCREEN} › Resultados`,
      });
    }),
  };

  const findCard: RegisteredTool = {
    name: 'find_loyalty_card',
    version: '1',
    domain: LOYALTY_TOOL_DOMAIN,
    description:
      'Busca la tarjeta de sellos de un cliente por nombre o celular y dice cuántos sellos y premios tiene. Úsala para «¿cuántos sellos lleva Ana?», «¿quién tiene un premio sin reclamar?» o antes de corregir sellos. No la uses para los datos de contacto o compras del cliente (find_customer) ni para saber por qué una venta no sumó (explain_loyalty_sale). Requiere search, card_id o filter. Devuelve las tarjetas encontradas y, si es una sola, sus últimos movimientos y premios; el celular siempre sale oculto.',
    parameters: {
      type: 'object',
      properties: {
        search: { type: 'string', description: 'Nombre o celular del cliente.' },
        card_id: { type: 'number', description: 'Id de la tarjeta, de una búsqueda anterior.' },
        filter: {
          type: 'string',
          enum: [...LOYALTY_CARD_FILTERS],
          description:
            'all (por defecto), in_progress con sellos, with_reward con premio por reclamar, owes debe sellos, past de una tarjeta que ya terminó.',
        },
        limit: { type: 'number', description: `Cuántas mostrar (por defecto ${LIST_DEFAULT}, máximo ${LIST_MAX}).` },
      },
    },
    requiredPermissions: [LOYALTY_READ_PERMISSION],
    readOnly: true,
    discovery: {
      synonyms: ['sellos de un cliente', 'buscar tarjeta de sellos', 'premio sin reclamar', 'movimientos de la tarjeta'],
    },
    handler: reads(async (args, actor) => {
      const filter = args.filter ?? 'all';
      if (!LOYALTY_CARD_FILTERS.includes(filter)) {
        return loyaltyRefusal('Ese filtro no existe.', `Usa uno de estos: ${LOYALTY_CARD_FILTERS.join(', ')}.`);
      }
      let card_id = toPositiveInt(args.card_id);
      if (!card_id) {
        const search = cleanString(typeof args.search === 'number' ? String(args.search) : args.search)?.slice(0, 100);
        if (!search && args.filter == null) {
          return loyaltyRefusal('Falta saber de quién es la tarjeta.', 'Pide el nombre o el celular del cliente y pásalo en search.');
        }
        const limit = Math.min(toPositiveInt(args.limit) ?? LIST_DEFAULT, LIST_MAX);
        const found = await customers.list(actor, { page: 1, limit, search, filter });
        if (found.total !== 1) {
          return loyaltyAnswer({
            total: found.total,
            cards: found.data.map(({ id, ...card }) => ({ card_id: id, ...card })),
            ...(found.total
              ? { next_step: 'Para ver los movimientos de una, llama de nuevo con su card_id.' }
              : { note: 'Nadie con ese dato tiene la tarjeta en esta lista. Las que ya terminaron salen con filter=past.' }),
          });
        }
        card_id = found.data[0].id;
      }
      const [{ id, ledger, ledger_truncated, reward_history, ...card }, { timezone }] = await Promise.all([
        customers.detail(actor, card_id),
        catalog.store(actor.store_id),
      ]);
      const day = (date: Date | null) => date && localDateString(date, timezone);
      return loyaltyAnswer({
        total: 1,
        card: { card_id: id, ...card, last_earned_at: day(card.last_earned_at), enrolled_at: day(card.enrolled_at) },
        movements: ledger.slice(0, MOVES_SHOWN).map((move) => ({
          day: day(move.created_at),
          kind: MOVE[move.kind] ?? 'Movimiento de la tarjeta',
          stamps: move.stamps,
          store: move.store,
          order_or_plan: move.source_number,
          reason: move.kind === 'manual' ? move.reason : null,
        })),
        more_movements: ledger_truncated || ledger.length > MOVES_SHOWN,
        rewards: reward_history.map((reward) => ({
          reward: reward.label,
          status: reward.status,
          expires_on: day(reward.expires_at),
          used_on: day(reward.used_at),
          used_store: reward.used_store,
        })),
      });
    }),
  };

  const explainSale: RegisteredTool = {
    name: 'explain_loyalty_sale',
    version: '1',
    domain: LOYALTY_TOOL_DOMAIN,
    description:
      'Explica cuántos sellos dio una venta y, si no dio, por qué: compra menor al mínimo, sin cliente, tarjeta en pausa, tiempo de espera y otras razones. Úsala para «¿por qué esta venta no sumó sello?». No la uses para ver los sellos de un cliente (find_loyalty_card) ni para corregirlos (adjust_loyalty_stamps). Requiere order_id (sale de find_order). Devuelve los sellos, la razón en palabras y cómo quedó la tarjeta.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'number', description: 'Id de la orden, de find_order.' } },
      required: ['order_id'],
    },
    requiredPermissions: [LOYALTY_READ_PERMISSION],
    readOnly: true,
    discovery: {
      synonyms: ['venta sin sello', 'no sumó el sello', 'por qué no dio sello', 'sellos de una compra'],
    },
    handler: reads(async (args, actor) => {
      const order_id = toPositiveInt(args.order_id);
      if (!order_id) return loyaltyRefusal('Falta la venta.', 'Búscala con find_order y pasa su id en order_id.');
      if (!(await storeSettings.read(actor.store_id)).enabled) {
        return loyaltyRefusal(
          'La fidelidad está apagada en esta tienda: ninguna venta da sellos.',
          `Se enciende al activar la tarjeta, o en ${LOYALTY_SCREEN}.`,
        );
      }
      const [sale, currency, { timezone }] = await Promise.all([
        sales.order(actor.store_id, order_id),
        catalog.currency(actor.store_id),
        catalog.store(actor.store_id),
      ]);
      const reward = (row: {
        reward_type: string;
        reward_value: unknown;
        max_discount: unknown;
        product_name: string | null;
      }) =>
        rewardLabel(
          {
            reward_type: row.reward_type as LoyaltyProgramRules['reward_type'],
            reward_value: row.reward_value == null ? null : Number(row.reward_value),
            reward_max_discount: row.max_discount == null ? null : Number(row.max_discount),
          },
          row.product_name,
          currency,
        );
      const explanation =
        sale.status === 'pending'
          ? 'Todavía no hay resultado: falta pagarla del todo o se está calculando.'
          : sale.reason
            ? reasonText(sale.reason, sale.reason_facts, { currency, timezone })
            : sale.stamps > 0
              ? `La venta dio ${plural(sale.stamps, 'sello', 'sellos')}.`
              : 'La venta no dio sellos.';
      return loyaltyAnswer({
        status: sale.status,
        stamps: sale.stamps,
        reason: sale.reason,
        explanation,
        card: sale.card && {
          card_id: sale.card.id,
          stamps: sale.card.stamps_balance,
          stamps_required: sale.card.stamps_required,
          next_reward: reward(sale.card.next_reward),
        },
        rewards_earned: sale.rewards.map((row) => ({
          reward: reward(row),
          expires_on: row.expires_at && localDateString(row.expires_at, timezone),
        })),
      });
    }),
  };

  const listExpiring: RegisteredTool = {
    name: 'list_expiring_loyalty_rewards',
    version: '1',
    domain: LOYALTY_TOOL_DOMAIN,
    description:
      'Lista los premios de la tarjeta de sellos que están por vencer y todavía no se reclaman, del más próximo al más lejano. Úsala para «¿qué premios vencen esta semana?» o «¿a quién le recuerdo su premio?». No la uses para cupones (list_coupons) ni para membresías por vencer (list_memberships). No tiene requisitos; days cambia el plazo. Devuelve el total, el cliente con su celular oculto, el premio y el día en que vence.',
    parameters: {
      type: 'object',
      properties: {
        days: { type: 'number', description: 'Días hacia adelante, de 1 a 60 (por defecto 7).' },
        limit: { type: 'number', description: `Cuántos mostrar (por defecto ${LIST_DEFAULT}, máximo ${LIST_MAX}).` },
      },
    },
    requiredPermissions: [LOYALTY_READ_PERMISSION],
    readOnly: true,
    discovery: {
      synonyms: ['premios por vencer', 'premios que vencen', 'recompensas a punto de vencer', 'recordar premio'],
    },
    handler: reads(async (args, actor) => {
      const days = args.days == null ? 7 : toPositiveInt(args.days);
      if (!days || days > 60) return loyaltyRefusal('El plazo va de 1 a 60 días.', 'Corrige days y vuelve a consultar.');
      const limit = Math.min(toPositiveInt(args.limit) ?? LIST_DEFAULT, LIST_MAX);
      const [found, { timezone }] = await Promise.all([
        customers.expiringRewards(actor, { days, limit }),
        catalog.store(actor.store_id),
      ]);
      return loyaltyAnswer({
        days,
        total: found.total,
        rewards: found.data.map(({ label, expires_at, ...row }) => ({
          ...row,
          reward: label,
          expires_on: expires_at && localDateString(expires_at, timezone),
        })),
      });
    }),
  };

  // ── Crear, cambiar, activar y pausar ───────────────────────────────────────

  /** La misma revisión para la vista previa y al ejecutar. */
  async function planSave(args: Args, actor: LoyaltyActor) {
    const fail = (error: string) => ({ ok: false as const, error });
    const { store, program, example } = await programs.overview(actor);
    if (program && !program.is_owner) {
      return fail(`Solo «${program.owner_store_name}», la tienda que creó la tarjeta, puede cambiarla.`);
    }
    const sent = (key: string) => args[key] !== undefined && args[key] !== null;
    if (![...DESIGN_FIELDS, ...RULE_FIELDS].some(sent) && program) return fail('Falta decir qué cambia de la tarjeta.');
    for (const [field, [label, min, max]] of Object.entries(RANGES)) {
      if (!sent(field) || (CLEARED_BY_ZERO.has(field) && Number(args[field]) === 0)) continue;
      const value = Number(args[field]);
      if (!Number.isInteger(value) || value < min || value > max) return fail(`${label}: escribe un número entero de ${min} a ${max}.`);
    }

    const pick = (keys: readonly string[]) =>
      Object.fromEntries(
        keys.filter(sent).map((key) => [
          key,
          (CLEARED_BY_ZERO.has(key) && Number(args[key]) === 0) || (CLEARED_BY_EMPTY.has(key) && args[key] === '')
            ? null
            : args[key],
        ]),
      );
    const before = program ?? example;
    const design = { ...before.design, ...pick(DESIGN_FIELDS) };
    // Con otro fondo, el texto y los sellos se ajustan para que se lean, salvo que los escojan.
    if (sent('bg_color') && !sent('fg_color') && !sent('accent_color') && unreadableOrInvalid(design)) {
      const { fg_color, accent_color } = exampleDesign(String(args.bg_color));
      Object.assign(design, { fg_color, accent_color });
    }
    const other_reward = sent('reward_type') && args.reward_type !== before.rules.reward_type;
    const other_product = sent('reward_product_id') && Number(args.reward_product_id) !== before.rules.reward_product_id;
    const merged = {
      ...before.rules,
      // Un 20 % no puede volverse $20 al cambiar de clase de premio.
      ...(other_reward ? { reward_value: null, reward_max_discount: null } : {}),
      ...(other_product ? { reward_variant_id: null } : {}),
      ...pick(RULE_FIELDS),
    };
    const checked = toValidatedDto(SaveLoyaltyProgramDto, { design, rules: merged });
    if (!checked.ok) {
      const color = [design.bg_color, design.fg_color, design.accent_color].some((value) => !HEX.test(String(value)));
      return fail(color ? 'Los colores van como #1F2937.' : checked.message);
    }
    const rules = cleanRules({ ...checked.dto.rules });
    const next: Design = { ...checked.dto.design, card_title: checked.dto.design.card_title || null };
    const problem = invalidRule(rules) ?? unreadableDesign(next);
    if (problem) return fail(problem);

    const new_rules = !program || !sameRules(program.rules, rules);
    const new_design = !program || DESIGN_FIELDS.some((key) => (program.design[key] || null) !== (next[key] || null));
    if (!new_rules && !new_design) return fail('La tarjeta ya está así: no hay nada que cambiar.');
    if (program && program.status !== 'draft' && new_rules) {
      const missing = missingRule(rules);
      if (missing) return fail(missing);
      const current = cleanRules(program.rules);
      if (program.stores.length > 1 && !(sameReward(current, rules) && sameEarnItems(current, rules))) {
        return fail(
          `La tarjeta la comparten ${program.stores.length} sedes y cada una entrega sus propios productos. Cambia el premio o los productos en ${LOYALTY_SCREEN}, donde se escogen los de cada sede.`,
        );
      }
    }
    return { ok: true as const, store, program, rules, design: next, new_rules, new_design };
  }

  const saveProgram: RegisteredTool = {
    name: 'save_loyalty_program',
    version: '1',
    domain: LOYALTY_TOOL_DOMAIN,
    description:
      'Propone crear la tarjeta de sellos de la tienda, o cambiar sus reglas, su premio o su diseño. Úsala para «hazme una tarjeta: 8 compras y un café gratis» o «sube la compra mínima a 20.000». No la uses para encenderla (activate_loyalty_program), detenerla (pause_loyalty_program) ni para corregir sellos de un cliente (adjust_loyalty_stamps). Requiere lo que cambia; lo demás queda igual, y una nueva parte del ejemplo de get_loyalty_program. Los ids de producto salen de find_products. Devuelve la tarjeta guardada; si es nueva queda en borrador.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Nombre del programa (máx. 80).' },
        card_title: { type: 'string', description: 'Título de la tarjeta (máx. 40); vacío para el de siempre.' },
        bg_color: { type: 'string', description: 'Color de fondo, como #1F2937.' },
        fg_color: { type: 'string', description: 'Color del texto.' },
        accent_color: { type: 'string', description: 'Color de los sellos.' },
        icon: { type: 'string', enum: [...LOYALTY_ICONS], description: 'Dibujo del sello.' },
        earn_mode: {
          type: 'string',
          enum: ['purchase', 'amount', 'product'],
          description: 'Un sello por compra, por cada cierto valor (amount_per_stamp) o por producto participante.',
        },
        min_purchase: { type: 'number', description: 'Compra mínima para sumar; 0 sin mínimo.' },
        amount_per_stamp: { type: 'number', description: 'Dinero que vale un sello, con earn_mode=amount.' },
        max_stamps_per_sale: { type: 'number', description: 'Máximo de sellos por compra (1 a 20).' },
        stamps_required: { type: 'number', description: 'Sellos para ganar el premio (3 a 20).' },
        welcome_stamps: { type: 'number', description: 'Sellos de regalo al empezar (0 a 3).' },
        cooldown_minutes: { type: 'number', description: 'Minutos de espera entre un sello y otro; 0 sin espera.' },
        inactivity_months: { type: 'number', description: 'Meses sin comprar para que venzan los sellos; 0 si no vencen.' },
        reward_type: {
          type: 'string',
          enum: ['product', 'percent', 'fixed', 'store_credit'],
          description: 'Producto gratis, porcentaje, valor fijo de descuento o saldo a favor.',
        },
        reward_product_id: { type: 'number', description: 'Producto que se gana.' },
        reward_variant_id: { type: 'number', description: 'Presentación del producto; sin ella, cualquiera.' },
        reward_value: { type: 'number', description: 'Porcentaje o dinero del premio.' },
        reward_max_discount: { type: 'number', description: 'Tope en dinero del porcentaje; 0 sin tope.' },
        claim_days: { type: 'number', description: 'Días para reclamar el premio (1 a 365).' },
        on_complete: {
          type: 'string',
          enum: ['restart', 'stop'],
          description: 'Al completarla: empezar otra o terminar para esa persona.',
        },
        terms_text: { type: 'string', description: 'Otras condiciones que lee el cliente; vacío para quitarlas.' },
        earn_product_ids: {
          type: 'array',
          items: { type: 'number' },
          description: 'Productos que suman sello, con earn_mode=product. Reemplaza la lista.',
        },
        earn_category_ids: {
          type: 'array',
          items: { type: 'number' },
          description: 'Categorías que suman sello, con earn_mode=product. Reemplaza la lista.',
        },
      },
    },
    requiredPermissions: [LOYALTY_MANAGE_PERMISSION],
    requiresConfirmation: true,
    discovery: {
      synonyms: ['crear tarjeta de sellos', 'cambiar reglas de la tarjeta', 'cambiar el premio', 'diseño de la tarjeta'],
    },
    preview: previews(PROGRAM_CARD, async (args, actor) => {
      const plan = await planSave(args, actor);
      if (!plan.ok) return loyaltyPreviewError(PROGRAM_CARD, plan.error);
      const { program, rules, design, new_rules, new_design } = plan;
      const [currency, estimate, items] = await Promise.all([
        catalog.currency(actor.store_id),
        catalog.estimate(actor.store_id, rules),
        new_rules ? catalog.itemNames(actor.store_id, rules) : null,
      ]);
      const before = program && {
        rules: program.rules,
        reward: program.reward_label,
        earn_products: program.earn_products.map(({ name }) => name),
        earn_categories: program.earn_categories.map(({ name }) => name),
      };
      const changes = [
        ...(new_design ? changedRows(program && designRows(program.design), designRows(design)) : []),
        ...(items
          ? changedRows(
              before && ruleRows(before, currency),
              ruleRows({ ...items, rules, reward: rewardLabel(rules, items.reward, currency) }, currency),
            )
          : []),
      ].filter((change) => program || change.to !== 'Ninguno');
      const missing = missingRule(rules);
      const draft = !program || program.status === 'draft';
      return {
        status: 'ok',
        target: design.name,
        label: program ? `Cambiar la tarjeta «${design.name}»` : `Crear la tarjeta «${design.name}»`,
        changes: [...changes, costRow(rewardCostText(estimate, currency))],
        message: [
          draft && 'Queda en borrador: los clientes no la ven hasta que la actives.',
          draft && missing && `Para activarla falta: ${missing}`,
          !draft &&
            new_rules &&
            `Las tarjetas ya empezadas (${program!.counts.cards}) terminan con las condiciones de antes; las nuevas usan estas.`,
          !draft && new_design && 'El diseño cambia en todas las tarjetas.',
        ]
          .filter(Boolean)
          .join(' '),
        domain: LOYALTY_TOOL_DOMAIN,
        approvedState: { program: programState(program) },
      };
    }),
    handler: writes(async (args, actor) => {
      const plan = await planSave(args, actor);
      if (!plan.ok) return loyaltyRefusal(plan.error);
      const { program, rules, design, new_rules, new_design } = plan;
      if (moved(args, programState(program))) return loyaltyRefusal(MOVED);
      if (program) {
        const change = { ...(new_design && { design }), ...(new_rules && { rules }) };
        await programs.update(actor, program.id, change, undefined, programState(program));
      } else {
        await programs.create(actor, { design, rules });
      }
      const draft = !program || program.status === 'draft';
      return loyaltyAnswer({
        summary: program ? 'Tarjeta de fidelidad actualizada.' : 'Tarjeta de fidelidad creada en borrador.',
        ...(await reread(actor)),
        next_step: draft
          ? 'Está en borrador. Si la persona la quiere encender, usa activate_loyalty_program.'
          : `Dile a la persona que la vea en ${LOYALTY_SCREEN}.`,
      });
    }),
  };

  async function planActivate(args: Args, actor: LoyaltyActor) {
    const fail = (error: string) => ({ ok: false as const, error });
    const { program } = await programs.overview(actor);
    if (!program) return fail('La tienda no tiene una tarjeta para activar. Créala primero con save_loyalty_program.');
    if (!program.is_owner) return fail(`Solo «${program.owner_store_name}», la tienda que creó la tarjeta, puede activarla.`);
    if (program.status === 'active') return fail('La tarjeta ya está activa.');
    if (program.status === 'draft') {
      if (program.missing) return fail(`Todavía no se puede activar. ${program.missing}`);
      if (args.accept_brand !== true) {
        return fail(
          'Pregunta a la persona si la marca y el logo son suyos o puede usarlos, y proponlo de nuevo con accept_brand=true solo si lo confirma.',
        );
      }
    }
    return { ok: true as const, program };
  }

  const activateProgram: RegisteredTool = {
    name: 'activate_loyalty_program',
    version: '1',
    domain: LOYALTY_TOOL_DOMAIN,
    description:
      'Propone activar la tarjeta de sellos que está en borrador, o reanudar la que está en pausa: desde ese momento las compras suman sellos y los clientes la pueden pedir. Úsala para «activa mi tarjeta de fidelidad» o «reanúdala». No la uses para crearla o cambiarle algo (save_loyalty_program). Requiere que no le falte nada (get_loyalty_program) y, la primera vez, accept_brand dicho por la persona. Devuelve el estado en que quedó y sus condiciones.',
    parameters: {
      type: 'object',
      properties: {
        accept_brand: {
          type: 'boolean',
          description:
            'La persona confirmó que la marca y el logo son suyos o puede usarlos. Solo la primera vez; nunca lo supongas.',
        },
      },
    },
    requiredPermissions: [LOYALTY_MANAGE_PERMISSION],
    requiresConfirmation: true,
    discovery: {
      synonyms: ['activar tarjeta de fidelidad', 'reanudar la tarjeta', 'encender los sellos', 'publicar la tarjeta'],
    },
    preview: previews(PROGRAM_CARD, async (args, actor) => {
      const plan = await planActivate(args, actor);
      if (!plan.ok) return loyaltyPreviewError(PROGRAM_CARD, plan.error);
      const { program } = plan;
      const first = program.status === 'draft';
      const rules = cleanRules(program.rules);
      const [currency, estimate] = await Promise.all([
        catalog.currency(actor.store_id),
        catalog.estimate(actor.store_id, rules),
        first ? catalog.itemNames(actor.store_id, rules) : null,
      ]);
      return {
        status: 'ok',
        target: program.design.name,
        label: `${first ? 'Activar' : 'Reanudar'} la tarjeta «${program.design.name}»`,
        changes: [
          { field: 'status', label: 'Estado', from: STATUS[program.status], to: STATUS.active },
          { field: 'conditions', label: 'Condiciones que leen los clientes', from: null, to: program.conditions.join(' ') },
          ...(first
            ? [{ field: 'accept_brand', label: 'Marca y logo', from: null, to: 'Son de la tienda o puede usarlos' }]
            : []),
          ...(program.ends_on ? [{ field: 'ends_on', label: 'Fecha de fin', from: program.ends_on, to: program.ends_on }] : []),
          costRow(rewardCostText(estimate, currency)),
        ],
        message: first
          ? 'Desde ahora las compras pagadas suman sellos y la tarjeta se ofrece a los clientes de la tienda.'
          : `Las compras vuelven a sumar sellos en ${plural(program.counts.cards, 'tarjeta', 'tarjetas')}.`,
        domain: LOYALTY_TOOL_DOMAIN,
        approvedState: { program: programState(program) },
      };
    }),
    handler: writes(async (args, actor) => {
      const plan = await planActivate(args, actor);
      if (!plan.ok) return loyaltyRefusal(plan.error);
      if (moved(args, programState(plan.program))) return loyaltyRefusal(MOVED);
      await programs.activate(actor, plan.program.id, args.accept_brand === true, undefined, programState(plan.program));
      return loyaltyAnswer({
        summary: `La tarjeta «${plan.program.design.name}» quedó activa.`,
        ...(await reread(actor)),
        next_step: `El QR para imprimir y dónde se ofrece se ven en ${LOYALTY_SCREEN}.`,
      });
    }),
  };

  async function planPause(actor: LoyaltyActor) {
    const fail = (error: string) => ({ ok: false as const, error });
    const { program } = await programs.overview(actor);
    if (!program) return fail('La tienda no tiene una tarjeta de fidelidad.');
    if (!program.is_owner) return fail(`Solo «${program.owner_store_name}», la tienda que creó la tarjeta, puede pausarla.`);
    if (program.status !== 'active') return fail('Solo se puede pausar una tarjeta activa.');
    return { ok: true as const, program };
  }

  const pauseProgram: RegisteredTool = {
    name: 'pause_loyalty_program',
    version: '1',
    domain: LOYALTY_TOOL_DOMAIN,
    description:
      'Propone poner en pausa la tarjeta de sellos: las compras dejan de sumar y nadie pierde lo que ya ganó. Úsala para «pausa la tarjeta de fidelidad» o «detén los sellos por ahora». No la uses para terminarla en una fecha, que se hace en Marketing › Fidelidad, ni para cambiar reglas (save_loyalty_program). Requiere una tarjeta activa. Devuelve el estado en que quedó; se vuelve a encender con activate_loyalty_program.',
    parameters: { type: 'object', properties: {} },
    requiredPermissions: [LOYALTY_MANAGE_PERMISSION],
    requiresConfirmation: true,
    discovery: {
      synonyms: ['pausar tarjeta de fidelidad', 'detener los sellos', 'suspender el programa de sellos', 'parar la tarjeta'],
    },
    preview: previews(PROGRAM_CARD, async (_args, actor) => {
      const plan = await planPause(actor);
      if (!plan.ok) return loyaltyPreviewError(PROGRAM_CARD, plan.error);
      const { program } = plan;
      return {
        status: 'ok',
        target: program.design.name,
        label: `Pausar la tarjeta «${program.design.name}»`,
        changes: [
          { field: 'status', label: 'Estado', from: STATUS.active, to: STATUS.paused },
          { field: 'cards', label: 'Tarjetas que dejan de sumar', from: null, to: program.counts.cards },
          { field: 'live_rewards', label: 'Premios que siguen vigentes', from: null, to: program.counts.live_rewards },
          { field: 'reward_cost', label: 'Costo', from: null, to: 'No genera costo' },
        ],
        message:
          'Las compras no sumarán sellos hasta que la reanudes. Los sellos y los premios ya ganados se conservan.',
        domain: LOYALTY_TOOL_DOMAIN,
        approvedState: { program: programState(program) },
      };
    }),
    handler: writes(async (args, actor) => {
      const plan = await planPause(actor);
      if (!plan.ok) return loyaltyRefusal(plan.error);
      if (moved(args, programState(plan.program))) return loyaltyRefusal(MOVED);
      await programs.pause(actor, plan.program.id, undefined, programState(plan.program));
      return loyaltyAnswer({
        summary: `La tarjeta «${plan.program.design.name}» quedó en pausa.`,
        ...(await reread(actor)),
        next_step: 'Para reanudarla usa activate_loyalty_program.',
      });
    }),
  };

  // ── Ajustar sellos ─────────────────────────────────────────────────────────

  async function planAdjust(args: Args, actor: LoyaltyActor) {
    const fail = (error: string) => ({ ok: false as const, error });
    const card_id = toPositiveInt(args.card_id);
    if (!card_id) return fail('Falta la tarjeta. Búscala con find_loyalty_card.');
    const stamps = Number(args.stamps);
    if (!Number.isInteger(stamps) || stamps === 0 || Math.abs(stamps) > LOYALTY_MAX_ADJUSTMENT) {
      return fail(`El ajuste va de 1 a ${LOYALTY_MAX_ADJUSTMENT} sellos, para sumar o para quitar.`);
    }
    const reason = cleanString(args.reason) ?? '';
    if (reason.length < LOYALTY_MIN_REASON || reason.length > 200) {
      return fail(`Pregunta el motivo y escríbelo con ${LOYALTY_MIN_REASON} a 200 letras.`);
    }
    const card = await customers.detail(actor, card_id);
    if (card.status !== 'active') return fail('Esta tarjeta ya no está activa.');
    const total = card.stamps + stamps;
    if (stamps < 0 && total < 0 && !card.voidable_rewards) return fail('La tarjeta no tiene tantos sellos para quitar.');
    return { ok: true as const, card_id, stamps, reason, card, total };
  }

  const adjustStamps: RegisteredTool = {
    name: 'adjust_loyalty_stamps',
    version: '1',
    domain: LOYALTY_TOOL_DOMAIN,
    description:
      'Propone sumar o quitar hasta 3 sellos en la tarjeta de un cliente, con un motivo que queda registrado. Úsala para «súmale un sello a Ana, se nos pasó» o «quítale el sello que le dimos por error». No la uses para entregar o usar un premio en una venta, que se hace en la caja, ni para cambiar las reglas de todos (save_loyalty_program). Requiere card_id (find_loyalty_card), stamps y el motivo dicho por la persona. Devuelve los sellos y premios con que quedó la tarjeta.',
    parameters: {
      type: 'object',
      properties: {
        card_id: { type: 'number', description: 'Id de la tarjeta, de find_loyalty_card.' },
        stamps: { type: 'number', description: 'Sellos que se suman (1 a 3) o se quitan (-1 a -3).' },
        reason: { type: 'string', description: 'Motivo, de 10 a 200 letras, con las palabras de la persona.' },
      },
      required: ['card_id', 'stamps', 'reason'],
    },
    requiredPermissions: [LOYALTY_ADJUST_PERMISSION],
    requiresConfirmation: true,
    discovery: {
      synonyms: ['sumar un sello', 'quitar un sello', 'corregir sellos', 'ajustar la tarjeta de un cliente'],
    },
    preview: previews('Ajuste de sellos', async (args, actor) => {
      const plan = await planAdjust(args, actor);
      if (!plan.ok) return loyaltyPreviewError('Ajuste de sellos', plan.error);
      const { card, stamps, reason, total } = plan;
      const promised = await programs.rewardOfCard(actor.store_id, plan.card_id);
      if (stamps > 0 && promised.ended) {
        return loyaltyPreviewError('Ajuste de sellos', 'El programa ya terminó: no se pueden sumar sellos.');
      }
      const completes = total >= card.stamps_required;
      const voids = stamps < 0 && total < 0;
      const name = card.customer_name || 'este cliente';
      const count = plural(Math.abs(stamps), 'sello', 'sellos');
      return {
        status: completes || voids ? 'warning' : 'ok',
        target: name,
        label: stamps > 0 ? `Sumar ${count} a ${name}` : `Quitar ${count} a ${name}`,
        changes: [
          {
            field: 'stamps',
            label: 'Sellos',
            from: `${card.stamps} de ${card.stamps_required}`,
            to: completes ? 'Tarjeta completa' : voids ? 'Se anula un premio' : `${total} de ${card.stamps_required}`,
          },
          { field: 'reward', label: 'Premio de la tarjeta', from: null, to: promised.label },
          stamps > 0
            ? costRow(rewardCostText(promised.estimate, promised.currency))
            : { field: 'reward_cost', label: 'Costo', from: null, to: 'No genera costo' },
          { field: 'reason', label: 'Motivo', from: null, to: reason },
        ],
        message: completes
          ? 'Con este cambio completa la tarjeta y gana su premio.'
          : voids
            ? 'No le alcanzan los sellos: se anulará un premio sin reclamar.'
            : 'Queda registrado con tu usuario y el motivo.',
        domain: LOYALTY_TOOL_DOMAIN,
        // La llave nace con la propuesta y se conserva al volver a revisarla: el mismo ajuste no se anota dos veces.
        approvedState: {
          card: cardState(card),
          idempotency_key: approvedState<{ idempotency_key?: string }>(args)?.idempotency_key ?? randomUUID(),
        },
      };
    }),
    handler: writes(async (args, actor) => {
      const plan = await planAdjust(args, actor);
      if (!plan.ok) return loyaltyRefusal(plan.error);
      const { card_id, stamps, reason, card } = plan;
      const approved = approvedState<{ card: string; idempotency_key: string }>(args);
      if (approved && approved.card !== cardState(card)) {
        return loyaltyRefusal(
          'La tarjeta cambió después de la vista previa, así que no se aplicó nada.',
          'Mira cómo está con find_loyalty_card y propón el ajuste de nuevo.',
        );
      }
      await customers.adjust(actor, card_id, {
        stamps,
        reason,
        idempotency_key: approved?.idempotency_key ?? randomUUID(),
        // Se vuelve a comparar con la tarjeta bloqueada: pudo sumar una venta en este instante.
        expected: approved ? { cycle_no: card.cycle_no, stamps: card.stamps } : undefined,
      });
      return loyaltyAnswer({
        summary: `${stamps > 0 ? 'Se sumaron' : 'Se quitaron'} ${plural(Math.abs(stamps), 'sello', 'sellos')} a ${card.customer_name || 'la tarjeta'}.`,
        ...(await readBack(
          () => customers.detail(actor, card_id),
          (saved) => ({
            cliente: saved.customer_name,
            sellos: saved.stamps,
            sellos_para_el_premio: saved.stamps_required,
            premios_sin_reclamar: saved.rewards,
          }),
          'find_loyalty_card',
        )),
      });
    }),
  };

  return [
    getProgram,
    getResults,
    findCard,
    explainSale,
    listExpiring,
    saveProgram,
    activateProgram,
    pauseProgram,
    adjustStamps,
  ];
}

const HEX = /^#[0-9a-f]{6}$/i;
/** Un color mal escrito lo rechaza después la validación, con su mensaje. */
const unreadableOrInvalid = (design: Pick<Design, 'bg_color' | 'fg_color' | 'accent_color'>): boolean =>
  HEX.test(String(design.bg_color)) && unreadableDesign(design) != null;

const cardState = (card: {
  status: string;
  cycle_no: number;
  stamps: number;
  stamps_required: number;
  voidable_rewards: number;
}): string => JSON.stringify([card.status, card.cycle_no, card.stamps, card.stamps_required, card.voidable_rewards]);
