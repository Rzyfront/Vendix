import { RegisteredTool } from '../interfaces/tool.interface';
import { CustomersService } from '../../../domains/store/customers/customers.service';
import { fullName, formatDocument } from '../_adapters/customer.adapter';
import { toolErrorMessage } from '../tool-error-guide';
import { withReadMany } from '../read-many';
import { givenArg } from '../tool-args.validator';
import { orderBalanceDue } from '../../../domains/store/orders/shared/pending-balance.util';

export interface CustomerToolDeps {
  customersService: CustomersService;
}

/**
 * Upper bound for the in-memory fuzzy pass of `find_customer`. It only runs
 * when the SQL pass found nothing, and it exists because Postgres `ILIKE` is
 * case-insensitive but NOT accent-insensitive: a user who dictates "martinez"
 * never matches a stored "Martínez". Scanning is capped and the response says
 * out loud when the cap was reached instead of pretending the catalog ended.
 */
const FUZZY_SCAN_CAP = 600;

/** Strips diacritics so "Martínez" and "martinez" compare equal. */
function deburr(value: unknown): string {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function normalize(value: unknown): string {
  return deburr(value).toLowerCase().trim();
}

function digitsOnly(value: unknown): string {
  return String(value ?? '').replace(/\D/g, '');
}

function clampLimit(raw: unknown, fallback: number, max: number): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(Math.floor(parsed), max);
}

/** Prisma `Decimal` arrives as an object; `Number()` on null must be 0. */
function toAmount(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function isoDate(value: unknown): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function daysSince(value: unknown, reference: Date): number | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) return null;
  return Math.max(
    0,
    Math.floor((reference.getTime() - date.getTime()) / 86_400_000),
  );
}

/**
 * Store-scoped predicate for "this row is a customer of THIS store".
 * `users` is not auto-scoped, so this must be spread into every `where`.
 */
function customerScope(storeId: number, includeArchived: boolean) {
  return {
    store_users: { some: { store_id: storeId } },
    user_roles: { some: { roles: { name: 'customer' } } },
    ...(includeArchived ? {} : { state: { not: 'archived' as const } }),
  };
}

/**
 * Quintile score (1..5) of `value` inside an ascending sorted population.
 * Degrades gracefully when the population is tiny (everyone lands mid-scale
 * instead of the function inventing spread that does not exist).
 */
export function quintileScore(sortedAsc: number[], value: number): number {
  if (sortedAsc.length < 5) return 3;
  let low = 0;
  let high = sortedAsc.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (sortedAsc[mid] < value) low = mid + 1;
    else high = mid;
  }
  const percentile = low / sortedAsc.length;
  return Math.min(5, Math.floor(percentile * 5) + 1);
}

export const RFM_DEFINITIONS: Record<string, string> = {
  Campeones: 'Compraron hace poco, compran seguido y son los que más gastan.',
  Leales: 'Compran con regularidad y siguen activos.',
  'Prometedores / nuevos':
    'Compraron hace poco pero todavía tienen pocas compras.',
  'Necesitan atención':
    'Actividad intermedia: ni recientes ni frecuentes. Se enfrían.',
  'En riesgo': 'Compraban seguido y llevan tiempo sin volver.',
  'No podemos perderlos':
    'Alto gasto histórico y hace mucho que no compran. Prioridad de recuperación.',
  Hibernando: 'Poca frecuencia y hace tiempo que no compran.',
  Perdidos: 'Sin compras en el tramo más antiguo del período analizado.',
};

export function rfmSegment(r: number, f: number, m: number): string {
  if (r >= 4 && f >= 4) return 'Campeones';
  if (r >= 3 && f >= 3) return 'Leales';
  if (r >= 4 && f <= 2) return 'Prometedores / nuevos';
  if (r === 3 && f <= 2) return 'Necesitan atención';
  if (r <= 2 && f >= 3) return 'En riesgo';
  if (r <= 2 && f <= 2 && m >= 4) return 'No podemos perderlos';
  if (r === 1) return 'Perdidos';
  return 'Hibernando';
}

/** Ascending populations the RFM quintiles are measured against. */
export interface RfmPopulation {
  recency: number[];
  frequency: number[];
  monetary: number[];
}

/**
 * R, F and M scores (1..5) of one customer. Recency is inverted on purpose:
 * fewer days since the last purchase must score higher. Shared by the agent
 * tool and the CRM profile so both always classify a customer the same way.
 */
export function rfmScores(
  sorted: RfmPopulation,
  recencyDays: number,
  orders: number,
  spent: number,
): { r: number; f: number; m: number } {
  return {
    r: 6 - quintileScore(sorted.recency, recencyDays),
    f: quintileScore(sorted.frequency, orders),
    m: quintileScore(sorted.monetary, spent),
  };
}

function frequencyBucket(orders: number): string {
  if (orders >= 13) return '13 o más compras';
  if (orders >= 7) return '7 a 12 compras';
  if (orders >= 4) return '4 a 6 compras';
  if (orders >= 2) return '2 a 3 compras';
  return '1 compra';
}

const SPENDING_LABELS = [
  'Gasto muy bajo',
  'Gasto bajo',
  'Gasto medio',
  'Gasto alto',
  'Gasto muy alto',
];

interface CustomerAggregate {
  customer_id: number;
  orders: number;
  spent: number;
  last_purchase_at: Date | null;
}

export function createCustomerTools(deps: CustomerToolDeps): RegisteredTool[] {
  const { customersService } = deps;

  /**
   * Purchase aggregates for a bounded set of customers. Only `finished`
   * orders count as revenue — that is the same state the store's own
   * dashboards use, so the assistant never quotes a number the operator
   * cannot reconcile on screen.
   */
  async function loadPurchaseStats(
    customerIds: number[],
  ): Promise<Map<number, CustomerAggregate>> {
    const stats = new Map<number, CustomerAggregate>();
    if (!customerIds.length) return stats;

    const grouped = await customersService.getPurchaseStatsForAgent(customerIds);

    for (const row of grouped as any[]) {
      if (row.customer_id == null) continue;
      stats.set(row.customer_id, {
        customer_id: row.customer_id,
        orders: row._count?._all ?? 0,
        spent: toAmount(row._sum?.grand_total),
        last_purchase_at: row._max?.created_at ?? null,
      });
    }

    return stats;
  }

  /**
   * The store's currency read off its own orders instead of settings: it
   * avoids coupling this module to `SettingsModule` and it is the currency the
   * amounts in this response were actually recorded in.
   */
  async function resolveCurrencyFromOrders(): Promise<string | null> {
    return customersService.resolveCurrencyFromOrdersForAgent();
  }

  return withReadMany([
    // ─── Tool 1: find_customer ───────────────────────────────────────
    {
      name: 'find_customer',
      version: '1',
      domain: 'customers',
      readOnly: true,
      description:
        'Busca un cliente por nombre, documento, teléfono o correo. Úsala para «el cliente Martínez», «busca el 300 123 4567» o, antes de registrar a alguien, «¿este número ya es cliente?» (con documento, telefono o email). No la uses para ver su historial (get_customer_history). Requiere query o uno de esos datos; solo encuentra clientes de esta tienda. Es el primer paso de todo lo que necesite un customer_id. Si hay varios, muéstralos todos y pide que confirme cuál; no elijas tú. Devuelve documento, teléfono, ciudad y última compra; el correo solo con detail. Ejemplo: {"query":"Martínez"}',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description:
              'Nombre, apellido, documento, teléfono o correo tal como lo dijo el usuario. Acepta texto parcial y sin tildes.',
          },
          limit: {
            type: 'number',
            description: 'Máximo de coincidencias. Por defecto 10, tope 25.',
          },
          include_archived: {
            type: 'boolean',
            description:
              'Incluir clientes archivados. Por defecto false; úsalo solo si el usuario pide expresamente uno dado de baja.',
          },
          documento: {
            type: 'string',
            description:
              'En vez de query: comprobar si este documento ya está registrado.',
          },
          telefono: {
            type: 'string',
            description: 'En vez de query: comprobar si este teléfono ya está registrado.',
          },
          email: {
            type: 'string',
            description: 'En vez de query: comprobar si este correo ya está registrado.',
          },
          detail: {
            type: 'boolean',
            description: 'Incluye el correo del cliente (por defecto no).',
          },
        },
      },
      requiredAlone: ['query'],
      requiredPermissions: ['store:customers:read'],
      handler: async (args, context) => {
        const storeId = context.store_id;
        if (!storeId) {
          return JSON.stringify({
            error:
              'Sin tienda en contexto: los clientes se resuelven siempre dentro de una tienda.',
          });
        }

        const rawQuery = String(args.query ?? '').trim();
        if (rawQuery.length < 2) {
          return JSON.stringify({
            error:
              'La búsqueda necesita al menos 2 caracteres. Pide al usuario el nombre, documento, teléfono o correo del cliente.',
          });
        }

        const limit = clampLimit(args.limit, 10, 25);
        const includeArchived = args.include_archived === true;
        const scope = customerScope(storeId, includeArchived);

        const digits = digitsOnly(rawQuery);
        const compactLength = rawQuery.replace(/\s+/g, '').length;
        const looksNumeric =
          digits.length >= 5 &&
          digits.length / Math.max(compactLength, 1) > 0.6;
        const looksLikeEmail = rawQuery.includes('@');

        let where: any;
        let matchedBy: string;

        if (looksNumeric) {
          matchedBy = 'documento_o_telefono';
          where = {
            ...scope,
            OR: [
              { document_number: { contains: digits } },
              { document_number: { contains: rawQuery } },
              { phone: { contains: digits } },
              { phone: { contains: rawQuery } },
            ],
          };
        } else if (looksLikeEmail) {
          matchedBy = 'correo';
          where = {
            ...scope,
            email: { contains: rawQuery, mode: 'insensitive' },
          };
        } else {
          matchedBy = 'nombre';
          // AND of per-token ORs: "juan martinez" requires both words, each of
          // them able to land on any identifying field. The accent-stripped
          // variant is OR'd in for stores that saved names without tildes.
          const tokens = rawQuery
            .split(/\s+/)
            .map((token) => token.trim())
            .filter((token) => token.length >= 2)
            .slice(0, 5);

          const conditions = (tokens.length ? tokens : [rawQuery]).map(
            (token) => {
              const variants = Array.from(new Set([token, deburr(token)]));
              return {
                OR: variants.flatMap((variant) => [
                  { first_name: { contains: variant, mode: 'insensitive' } },
                  { last_name: { contains: variant, mode: 'insensitive' } },
                  { email: { contains: variant, mode: 'insensitive' } },
                  { document_number: { contains: variant } },
                  { phone: { contains: variant } },
                ]),
              };
            },
          );

          where = { ...scope, AND: conditions };
        }

        let rows: any[] = await customersService.searchCustomerCardsForAgent(
          where,
          limit + 1,
        );

        let usedFuzzyPass = false;
        let scanCapReached = false;

        if (!rows.length) {
          // Accent-insensitive / phone-format-insensitive second pass. Bounded
          // scan, deliberately cheap: only the identifying columns.
          usedFuzzyPass = true;
          const pool: any[] = await customersService.searchCustomerCardsForAgent(
            scope,
            FUZZY_SCAN_CAP,
          );
          scanCapReached = pool.length === FUZZY_SCAN_CAP;

          const normalizedTokens = normalize(rawQuery)
            .split(/\s+/)
            .filter(Boolean);

          rows = pool
            .filter((user) => {
              const phoneDigits = digitsOnly(user.phone);
              const documentDigits = digitsOnly(user.document_number);

              if (looksNumeric) {
                return (
                  (phoneDigits.length > 0 && phoneDigits.endsWith(digits)) ||
                  (documentDigits.length > 0 && documentDigits.includes(digits))
                );
              }

              const haystack = normalize(
                [
                  user.first_name,
                  user.last_name,
                  user.email,
                  user.document_number,
                  phoneDigits,
                ]
                  .filter(Boolean)
                  .join(' '),
              );
              return normalizedTokens.every((token) =>
                haystack.includes(token),
              );
            })
            .slice(0, limit + 1);
        }

        const truncated = rows.length > limit;
        const page = rows.slice(0, limit);

        if (!page.length) {
          return JSON.stringify({
            query: rawQuery,
            match_count: 0,
            customers: [],
            scanned_cap_reached: scanCapReached || undefined,
            next_step:
              'Ningún cliente coincide. Pregunta al usuario por el documento o el teléfono; si tienes semantic_search disponible y lo describió de forma indirecta, pruébala. No inventes un customer_id.',
          });
        }

        const ids = page.map((user) => user.id);
        // Cities are read through the `users` relation, not through a
        // top-level `addresses` query: `addresses` IS store-scoped, and a
        // customer address saved from the POS can carry `store_id = null`,
        // which the scope filter would silently drop.
        const [stats, withAddresses, currency] = await Promise.all([
          loadPurchaseStats(ids),
          customersService.findCustomerCitiesForAgent(storeId, ids),
          resolveCurrencyFromOrders(),
        ]);

        const cityByUser = new Map<number, string>();
        for (const row of withAddresses) {
          const city = row.addresses?.[0]?.city;
          if (city) cityByUser.set(row.id, city);
        }

        const now = new Date();
        const customers = page.map((user) => {
          const aggregate = stats.get(user.id);
          return {
            customer_id: user.id,
            name: fullName(user),
            document: formatDocument(user),
            phone: user.phone ?? null,
            ...(args.detail === true && { email: user.email ?? null }),
            city: cityByUser.get(user.id) ?? null,
            state: user.state,
            finished_orders: aggregate?.orders ?? 0,
            total_spent: aggregate ? round2(aggregate.spent) : 0,
            last_purchase_at: isoDate(aggregate?.last_purchase_at ?? null),
            days_since_last_purchase: daysSince(
              aggregate?.last_purchase_at ?? null,
              now,
            ),
          };
        });

        return JSON.stringify({
          query: rawQuery,
          matched_by: usedFuzzyPass ? `${matchedBy}_aproximado` : matchedBy,
          match_count: customers.length,
          truncated: truncated || undefined,
          scanned_cap_reached: scanCapReached || undefined,
          ambiguous: customers.length > 1,
          currency: currency ?? undefined,
          customers,
          next_step:
            customers.length > 1
              ? 'Hay más de un cliente posible. Muéstraselos al usuario (nombre + documento + ciudad + última compra) y pídele que confirme cuál antes de seguir.'
              : 'Usa customer_id con get_customer_history para ver su historial de compras.',
        });
      },
    },

    // ─── Tool 2: get_customer_history ────────────────────────────────
    {
      name: 'get_customer_history',
      version: '1',
      domain: 'customers',
      readOnly: true,
      description:
        'Muestra la ficha de compras de un cliente: contacto, cuánto ha comprado, cuánto debe, últimas órdenes y productos que más lleva. Úsala para «qué compra Ana» o «cuánto nos debe». No la uses para su seguimiento comercial, notas y etiquetas (get_customer_crm_profile) ni para buscarlo por nombre (find_customer). Requiere customer_id de un cliente de esta tienda; si solo tienes el nombre, llama antes a find_customer. Devuelve totales, saldo pendiente, órdenes recientes y productos; el correo solo con detail. Ejemplo: {"customer_id":42,"limit":5}',
      parameters: {
        type: 'object',
        properties: {
          customer_id: {
            type: 'number',
            description: 'ID del cliente, obtenido con find_customer.',
          },
          limit: {
            type: 'number',
            description:
              'Cuántas órdenes recientes detallar. Por defecto 10, tope 25.',
          },
          include_top_products: {
            type: 'boolean',
            description:
              'Incluir los productos que más ha comprado. Por defecto true.',
          },
          detail: {
            type: 'boolean',
            description: 'Incluye el correo del cliente (por defecto no).',
          },
        },
        required: ['customer_id'],
      },
      requiredPermissions: ['store:customers:read'],
      handler: async (args, context) => {
        const storeId = context.store_id;
        if (!storeId) {
          return JSON.stringify({
            error:
              'Sin tienda en contexto: el historial de un cliente es siempre relativo a una tienda.',
          });
        }

        const customerId = Number(args.customer_id);
        if (!Number.isInteger(customerId) || customerId <= 0) {
          return JSON.stringify({
            error:
              'customer_id inválido. Resuelve el cliente con find_customer antes de pedir su historial.',
          });
        }

        const limit = clampLimit(args.limit, 10, 25);
        const includeTopProducts = args.include_top_products !== false;

        let customer: any;
        try {
          customer = await customersService.findOne(storeId, customerId);
        } catch {
          return JSON.stringify({
            error: `No existe un cliente con id ${customerId} en esta tienda.`,
            next_step:
              'Usa find_customer con el nombre, documento o teléfono para obtener el customer_id correcto.',
          });
        }

        const [recentOrders, finishedAggregate, openBalance, bookingsCount] =
          await Promise.all([
            customersService.getRecentOrdersForAgent(customerId, limit),
            customersService.getFinishedAggregateForAgent(customerId),
            customersService.getOpenBalanceForAgent(customerId),
            customersService.getBookingsCountForAgent(customerId),
          ]);

        let topProducts: any[] = [];
        if (includeTopProducts) {
          const grouped = (await customersService.getTopProductsForAgent(
            customerId,
          )) as any[];

          topProducts = grouped.map((row) => ({
            product: row.product_name,
            units: row._sum?.quantity ?? 0,
            amount: round2(toAmount(row._sum?.total_price)),
          }));
        }

        const finishedCount = finishedAggregate?._count?._all ?? 0;
        const totalSpent = toAmount(finishedAggregate?._sum?.grand_total);
        const now = new Date();
        const currency =
          recentOrders.find((order) => order.currency)?.currency ??
          (await resolveCurrencyFromOrders());

        const primaryAddress = customer.addresses?.[0] ?? null;

        return JSON.stringify({
          customer: {
            customer_id: customer.id,
            name: fullName(customer),
            document: formatDocument(customer),
            phone: customer.phone ?? null,
            ...(args.detail === true && { email: customer.email ?? null }),
            state: customer.state,
            person_type: customer.person_type ?? null,
            tax_regime: customer.tax_regime ?? null,
            is_withholding_agent: customer.is_withholding_agent ?? false,
            city: primaryAddress?.city ?? null,
            address: primaryAddress?.address_line1 ?? null,
            customer_since: isoDate(customer.created_at),
          },
          currency: currency ?? undefined,
          purchase_summary: {
            finished_orders: finishedCount,
            total_spent: round2(totalSpent),
            average_ticket:
              finishedCount > 0 ? round2(totalSpent / finishedCount) : 0,
            first_purchase_at: isoDate(finishedAggregate?._min?.created_at),
            last_purchase_at: isoDate(finishedAggregate?._max?.created_at),
            days_since_last_purchase: daysSince(
              finishedAggregate?._max?.created_at ?? null,
              now,
            ),
          },
          open_balance: {
            orders_with_balance: openBalance.orders,
            amount_due: round2(openBalance.amount),
            note: 'Suma del saldo por cobrar de órdenes vivas (excluye canceladas y borradores; de las reembolsadas cuenta solo los intereses que se decidió que el cliente siga debiendo, que se pagan en Cartera).',
          },
          bookings_count: bookingsCount,
          recent_orders: recentOrders.map((order) => ({
            order_id: order.id,
            order_number: order.order_number,
            state: order.state,
            channel: order.channel,
            total: round2(toAmount(order.grand_total)),
            paid: round2(toAmount(order.total_paid)),
            balance: orderBalanceDue(order),
            created_at: isoDate(order.created_at),
            completed_at: isoDate(order.completed_at),
          })),
          top_products: includeTopProducts ? topProducts : undefined,
          note: 'Los importes gastados solo cuentan órdenes en estado finished; recent_orders muestra todos los estados.',
        });
      },
    },

    // ─── Tool 3: get_customer_segments ───────────────────────────────
    {
      name: 'get_customer_segments',
      version: '1',
      domain: 'customers',
      readOnly: true,
      description:
        'Agrupa a los clientes según sus compras reales: recencia, frecuencia y gasto. Úsala para «quiénes son mis mejores clientes» o «qué clientes se me están enfriando». No la uses para ver los segmentos ya guardados (list_crm_segments) ni para proponer segmentos nuevos para campañas (propose_crm_segments). No tiene requisitos; solo cuenta órdenes finalizadas del período y analiza hasta 5000 clientes, avisando si llega al tope. Devuelve cada grupo con tamaño, gasto medio y ejemplos con customer_id. Ejemplo: {"criteria":"rfm","period_days":180}',
      parameters: {
        type: 'object',
        properties: {
          criteria: {
            type: 'string',
            enum: ['rfm', 'spending', 'frequency'],
            description:
              'rfm: recencia + frecuencia + gasto (por defecto). spending: quintiles de gasto. frequency: tramos por número de compras.',
          },
          period_days: {
            type: 'number',
            description:
              'Ventana de análisis en días hacia atrás. Por defecto 365, mínimo 30, máximo 1095.',
          },
          include_examples: {
            type: 'boolean',
            description:
              'Incluir ejemplos de clientes por grupo. Por defecto true.',
          },
          examples_per_segment: {
            type: 'number',
            description: 'Ejemplos por grupo. Por defecto 3, tope 5.',
          },
        },
      },
      requiredPermissions: ['store:customers:read'],
      handler: async (args, context) => {
        const storeId = context.store_id;
        if (!storeId) {
          return JSON.stringify({
            error:
              'Sin tienda en contexto: la segmentación se calcula por tienda.',
          });
        }

        const criteria = ['rfm', 'spending', 'frequency'].includes(
          String(args.criteria),
        )
          ? String(args.criteria)
          : 'rfm';
        const periodDays = Math.min(
          Math.max(Number(args.period_days) || 365, 30),
          1095,
        );
        const includeExamples = args.include_examples !== false;
        const examplesPerSegment = clampLimit(args.examples_per_segment, 3, 5);

        const now = new Date();
        const since = new Date(now.getTime() - periodDays * 86_400_000);

        const grouped = (await customersService.getSegmentPopulationForAgent(
          since,
        )) as any[];

        const population: CustomerAggregate[] = grouped
          .filter((row) => row.customer_id != null)
          .map((row) => ({
            customer_id: row.customer_id as number,
            orders: row._count?._all ?? 0,
            spent: toAmount(row._sum?.grand_total),
            last_purchase_at: row._max?.created_at ?? null,
          }));

        if (!population.length) {
          return JSON.stringify({
            criteria,
            period: { days: periodDays, from: since.toISOString() },
            customers_analyzed: 0,
            segments: [],
            note: 'No hay órdenes finalizadas en el período: no se puede segmentar todavía. Prueba con un period_days mayor.',
          });
        }

        const recencyDays = population.map(
          (row) => daysSince(row.last_purchase_at, now) ?? periodDays,
        );
        const sortedRecency = [...recencyDays].sort((a, b) => a - b);
        const sortedFrequency = population
          .map((row) => row.orders)
          .sort((a, b) => a - b);
        const sortedMonetary = population
          .map((row) => row.spent)
          .sort((a, b) => a - b);

        const buckets = new Map<string, CustomerAggregate[]>();
        const push = (segment: string, row: CustomerAggregate) => {
          const list = buckets.get(segment);
          if (list) list.push(row);
          else buckets.set(segment, [row]);
        };

        const spendingRanges = new Map<string, { min: number; max: number }>();

        population.forEach((row, index) => {
          const monetaryScore = quintileScore(sortedMonetary, row.spent);

          if (criteria === 'spending') {
            const label = SPENDING_LABELS[monetaryScore - 1];
            const range = spendingRanges.get(label);
            spendingRanges.set(label, {
              min: range ? Math.min(range.min, row.spent) : row.spent,
              max: range ? Math.max(range.max, row.spent) : row.spent,
            });
            push(label, row);
            return;
          }

          if (criteria === 'frequency') {
            push(frequencyBucket(row.orders), row);
            return;
          }

          const scores = rfmScores(
            {
              recency: sortedRecency,
              frequency: sortedFrequency,
              monetary: sortedMonetary,
            },
            recencyDays[index],
            row.orders,
            row.spent,
          );
          push(rfmSegment(scores.r, scores.f, scores.m), row);
        });

        const exampleIds = includeExamples
          ? Array.from(buckets.values()).flatMap((rows) =>
              [...rows]
                .sort((a, b) => b.spent - a.spent)
                .slice(0, examplesPerSegment)
                .map((row) => row.customer_id),
            )
          : [];

        const nameById = new Map<number, string>();
        if (exampleIds.length) {
          const users: any[] = await customersService.findCustomerNamesForAgent(
            storeId,
            exampleIds,
          );
          for (const user of users) nameById.set(user.id, fullName(user));
        }

        const totalCustomers = population.length;
        const segments = Array.from(buckets.entries())
          .map(([segment, rows]) => {
            const totalSpent = rows.reduce((sum, row) => sum + row.spent, 0);
            const totalOrders = rows.reduce((sum, row) => sum + row.orders, 0);
            const range = spendingRanges.get(segment);
            return {
              segment,
              definition:
                criteria === 'rfm'
                  ? RFM_DEFINITIONS[segment]
                  : criteria === 'spending'
                    ? `Gasto entre ${round2(range?.min ?? 0)} y ${round2(range?.max ?? 0)} en el período.`
                    : `Clientes con ${segment.toLowerCase()} en el período.`,
              customers: rows.length,
              share_pct: round2((rows.length / totalCustomers) * 100),
              avg_orders: round2(totalOrders / rows.length),
              avg_spent: round2(totalSpent / rows.length),
              total_spent: round2(totalSpent),
              examples: includeExamples
                ? [...rows]
                    .sort((a, b) => b.spent - a.spent)
                    .slice(0, examplesPerSegment)
                    .map((row) => ({
                      customer_id: row.customer_id,
                      name: nameById.get(row.customer_id) ?? null,
                      orders: row.orders,
                      spent: round2(row.spent),
                      days_since_last_purchase: daysSince(
                        row.last_purchase_at,
                        now,
                      ),
                    }))
                : undefined,
            };
          })
          .sort((a, b) => b.customers - a.customers);

        const currency = await resolveCurrencyFromOrders();

        return JSON.stringify({
          criteria,
          period: {
            days: periodDays,
            from: since.toISOString(),
            to: now.toISOString(),
          },
          currency: currency ?? undefined,
          customers_analyzed: totalCustomers,
          orders_considered: population.reduce(
            (sum, row) => sum + row.orders,
            0,
          ),
          population_capped: grouped.length === 5000 || undefined,
          segments,
          note: 'Solo se cuentan órdenes en estado finished dentro del período. Los clientes sin ninguna compra en la ventana no aparecen en ningún grupo.',
        });
      },
    },

    // ─── O-42 lookup_customer ──────────────────────────────────────────
    {
      name: 'lookup_customer',
      version: '1',
      domain: 'customers',
      readOnly: true,
      mergedInto: {
        tool: 'find_customer',
        when: (args) =>
          !givenArg(args.query) &&
          [args.documento, args.telefono, args.email].some(givenArg),
      },
      description:
        'Comprueba si un documento, teléfono o correo ya es cliente de la tienda. Úsala para «¿este número ya es cliente?» antes de registrar a alguien. No la uses para buscar por nombre (find_customer) ni para ver su historial (get_customer_history). Requiere al menos uno de documento, telefono o email. Solo consulta: no crea ni edita. Devuelve las coincidencias para que la persona confirme (el correo solo con detail); si no hay ninguna, se puede crear en el módulo de clientes.',
      parameters: {
        type: 'object',
        properties: {
          documento: {
            type: 'string',
            description:
              'Número de documento a buscar. Al menos uno de documento, telefono o email es obligatorio.',
          },
          telefono: {
            type: 'string',
            description: 'Teléfono a buscar.',
          },
          email: {
            type: 'string',
            description: 'Correo a buscar.',
          },
          detail: {
            type: 'boolean',
            description: 'Incluye el correo del cliente (por defecto no).',
          },
        },
      },
      requiredPermissions: ['store:customers:read'],
      handler: async (args, context) => {
        const storeId = context.store_id;
        if (!storeId) {
          return JSON.stringify({
            error:
              'Sin tienda en contexto: los clientes se resuelven siempre dentro de una tienda.',
          });
        }

        const keys = [args.documento, args.telefono, args.email]
          .map((key) => String(key ?? '').trim())
          .filter((key) => key.length > 0)
          .slice(0, 3);
        if (!keys.length) {
          return JSON.stringify({
            error:
              'Pasa al menos uno: documento, telefono o email del cliente a buscar.',
            next_step:
              'Pide al usuario el documento o el teléfono y vuelve a llamar.',
          });
        }

        const seen = new Map<number, { matched_by: string; user: any }>();
        try {
          for (const key of keys) {
            const result = await customersService.findAll(storeId, {
              search: key,
              limit: 5,
            });
            for (const user of result?.data ?? []) {
              if (!seen.has(user.id)) seen.set(user.id, { matched_by: key, user });
            }
          }
        } catch (error: any) {
          return JSON.stringify({
            error: `No se pudo buscar el cliente. ${toolErrorMessage(error)}`,
            next_step: 'Prueba a buscarlo con find_customer.',
          });
        }

        const customers = Array.from(seen.values()).map(({ matched_by, user }) => ({
          customer_id: user.id,
          name: fullName(user),
          document: formatDocument(user),
          phone: user.phone ?? null,
          ...(args.detail === true && { email: user.email ?? null }),
          city: user.addresses?.[0]?.city ?? null,
          state: user.state,
          matched_by,
        }));

        if (!customers.length) {
          return JSON.stringify({
            match_count: 0,
            customers: [],
            next_step:
              'No existe un cliente con esos datos en esta tienda. Si el usuario quiere registrarlo, créalo desde el módulo de clientes (esta lectura nunca crea duplicados).',
          });
        }

        return JSON.stringify({
          match_count: customers.length,
          ambiguous: customers.length > 1,
          customers,
          next_step:
            customers.length > 1
              ? 'Hay más de un posible cliente. Muéstraselos al usuario (nombre + documento + teléfono) y pídele que confirme cuál antes de seguir.'
              : 'Usa customer_id con get_customer_history para ver su ficha completa.',
        });
      },
    },

    // ─── O-43 get_customer_stats ─────────────────────────────────────────
    {
      name: 'get_customer_stats',
      version: '1',
      domain: 'customers',
      readOnly: true,
      description:
        'Resume la base de clientes: cuántos hay, cuántos han comprado, nuevos del mes, facturación y los que más compran. Úsala para «cuántos clientes tenemos» o «quiénes son los top». No la uses para agruparlos por comportamiento (get_customer_segments) ni para la ficha de uno (get_customer_history). No tiene requisitos. El ranking ordena por órdenes finalizadas; por defecto trae 5 y como máximo 20. Devuelve los totales y el ranking con customer_id.',
      parameters: {
        type: 'object',
        properties: {
          top_limit: {
            type: 'number',
            description:
              'Cuántos clientes traer en el ranking. Por defecto 5, tope 20.',
          },
        },
      },
      requiredPermissions: ['store:customers:read'],
      handler: async (args, context) => {
        const storeId = context.store_id;
        if (!storeId) {
          return JSON.stringify({
            error:
              'Sin tienda en contexto: las estadísticas de clientes son siempre por tienda.',
          });
        }

        const topLimit = clampLimit(args.top_limit, 5, 20);

        let stats: any;
        let top: any[];
        try {
          [stats, top] = await Promise.all([
            customersService.getStats(storeId),
            customersService.getTopCustomers(storeId, topLimit),
          ]);
        } catch (error: any) {
          return JSON.stringify({
            error: `No se pudieron calcular las estadísticas. ${toolErrorMessage(error)}`,
            next_step:
              'Puedes ver los clientes en el módulo de clientes, o agruparlos con get_customer_segments.',
          });
        }

        return JSON.stringify({
          resumen: {
            total_clientes: stats.total_customers ?? 0,
            clientes_activos: stats.active_customers ?? 0,
            nuevos_este_mes: stats.new_customers_this_month ?? 0,
            facturacion_clientes: round2(toAmount(stats.total_revenue)),
          },
          top_clientes: (top ?? []).map((user: any) => ({
            customer_id: user.id,
            name: fullName(user),
            document: formatDocument(user),
            phone: user.phone ?? null,
            email: user.email ?? null,
            ordenes_finalizadas: user.order_count ?? 0,
          })),
          nota: 'Activos = con al menos una orden en la tienda; la facturación suma solo órdenes finished; el ranking ordena por número de órdenes finalizadas.',
          next_step:
            'Usa customer_id con get_customer_history para ver la ficha de cualquiera del ranking.',
        });
      },
    },
  ]);
}
