import { CustomersService } from '../../../domains/store/customers/customers.service';
import { CrmPipelineService } from '../../../domains/store/customers/crm/pipeline/crm-pipeline.service';
import { CrmOpportunitiesQueryDto } from '../../../domains/store/customers/crm/pipeline/dto/crm-pipeline.dto';
import { CrmSegmentQueryService } from '../../../domains/store/customers/crm/segments/crm-segment-query.service';
import {
  CRM_RFM_PERIOD_DAYS,
  RfmGroupRow,
  rfmPeriodStart,
  scoreRfmPopulation,
} from '../../../domains/store/customers/crm/shared/crm-rfm';
import { RegisteredTool } from '../interfaces/tool.interface';
import {
  CRM_PERMISSIONS,
  CRM_TOOL_DOMAIN,
  cleanString,
  crmToolError,
  crmToolFailure,
  crmToolSuccess,
  requireStoreId,
  toPositiveInt,
  toValidatedDto,
} from './crm-tools.shared';
import {
  daysBetweenDateStrings,
  localDateString,
} from '../../../common/utils/store-timezone.util';

/**
 * CRM insights for Vex (QUI-1137, phase 1): read-only analysis that turns the
 * store's CRM data into decisions. Nothing here writes: a proposed segment is
 * created with `save_crm_segment` (which asks for confirmation) and a
 * follow-up with `create_crm_task`. Every count goes through the same
 * services as the screen, so the store scope and the seller visibility hold.
 */
export interface CrmInsightToolDeps {
  segmentQueryService: CrmSegmentQueryService;
  customersService: CustomersService;
  crmPipelineService: CrmPipelineService;
}

const DAY_MS = 86_400_000;

const STORE_NEXT_STEP =
  'Pide al usuario entrar a la tienda (panel de tienda) y repetir la consulta.';

export const PROPOSAL_GOALS = [
  'promocion',
  'reactivacion',
  'fidelizacion',
  'todos',
] as const;
export type ProposalGoal = (typeof PROPOSAL_GOALS)[number];

const PROPOSALS_DEFAULT = 3;
const PROPOSALS_MAX = 6;
/** "Dormant" means no purchase in this many days (the ticket's example). */
const DORMANT_DAYS = 60;

const STALLED_MIN_DAYS_DEFAULT = 7;
const STALLED_MIN_DAYS_MAX = 365;
/**
 * A stalled opportunity idle for this multiple of what is normal for the
 * other open cards of its stage is flagged as far above normal (it ranks
 * first). It never decides whether the card is stalled: `min_days` does.
 */
const STALLED_MEDIAN_FACTOR = 1.5;
/** Earliest civil day on Earth (UTC-12, IANA name with the inverted sign). */
const EARLIEST_TIMEZONE = 'Etc/GMT+12';
/** Stage probability from which an open opportunity is "likely to close". */
const LIKELY_PROBABILITY = 60;
const OPPORTUNITIES_DEFAULT = 10;
const OPPORTUNITIES_MAX = 25;

type SegmentFilter = {
  op: 'and' | 'or';
  rules: Array<{ field: string; cmp: string; value: unknown }>;
};

interface SegmentCandidate {
  key: string;
  name: string;
  goals: ProposalGoal[];
  why: string;
  suggested_action: string;
  filter: SegmentFilter;
}

/** Value at quantile `q` (0..1) of an ascending list. */
export function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return 0;
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(q * sorted.length) - 1),
  );
  return sorted[index];
}

/** Rounds a money threshold down to a readable figure (two significant digits). */
export function roundThreshold(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  const magnitude = 10 ** Math.max(0, Math.floor(Math.log10(value)) - 1);
  return Math.floor(value / magnitude) * magnitude;
}

function formatMoney(value: number): string {
  return `$${Math.round(value).toLocaleString('es-CO')}`;
}

function rfmFilter(segments: string[]): SegmentFilter {
  return {
    op: 'and',
    rules: [
      segments.length === 1
        ? { field: 'rfm', cmp: 'eq', value: segments[0] }
        : { field: 'rfm', cmp: 'in', value: segments },
    ],
  };
}

/**
 * Catalog of segment ideas, with thresholds measured on the store's own
 * buyers (`spentP75`, `ordersP75`). Each filter uses the documented rule
 * format, so `save_crm_segment` accepts it as is.
 */
export function buildSegmentCandidates(stats: {
  spentP75: number;
  ordersP75: number;
}): SegmentCandidate[] {
  const highSpend = roundThreshold(stats.spentP75);
  const frequent = Math.max(2, Math.ceil(stats.ordersP75));
  const candidates: SegmentCandidate[] = [
    {
      key: 'vip',
      name: 'Clientes VIP',
      goals: ['fidelizacion', 'promocion'],
      why: 'Compraron hace poco, compran seguido y son los que más gastan (RFM Campeones y Leales). Responden bien a beneficios exclusivos y lanzamientos.',
      suggested_action:
        'Acceso anticipado o un beneficio exclusivo; no hace falta un descuento grande.',
      filter: rfmFilter(['Campeones', 'Leales']),
    },
    {
      key: 'en_riesgo',
      name: 'Buenos clientes en riesgo',
      goals: ['reactivacion'],
      why: 'Compraban seguido o gastaban mucho y llevan tiempo sin volver (RFM En riesgo y No podemos perderlos). Son los que más vale la pena recuperar.',
      suggested_action:
        'Mensaje personal con una oferta de regreso por tiempo limitado.',
      filter: rfmFilter(['En riesgo', 'No podemos perderlos']),
    },
    ...(highSpend > 0
      ? [
          {
            key: 'dormidos_alto_gasto',
            name: `Alto gasto sin comprar hace ${DORMANT_DAYS} días`,
            goals: ['reactivacion', 'promocion'] as ProposalGoal[],
            why: `Han gastado en total ${formatMoney(highSpend)} o más (lo que gastó el 25 % que más compró en el último año) y no compran hace más de ${DORMANT_DAYS} días.`,
            suggested_action:
              'Recordatorio con sus productos habituales y un incentivo para volver.',
            filter: {
              op: 'and' as const,
              rules: [
                {
                  field: 'last_order_at',
                  cmp: 'older_than_days',
                  value: DORMANT_DAYS,
                },
                { field: 'total_spent', cmp: 'gte', value: highSpend },
              ],
            },
          },
        ]
      : []),
    {
      key: 'nuevos_prometedores',
      name: 'Nuevos prometedores',
      goals: ['fidelizacion', 'promocion'],
      why: 'Compraron hace poco pero todavía tienen pocas compras (RFM Prometedores / nuevos). Una segunda compra pronto los vuelve habituales.',
      suggested_action:
        'Bienvenida con un incentivo para la segunda compra en los próximos días.',
      filter: rfmFilter(['Prometedores / nuevos']),
    },
    {
      key: 'frecuentes',
      name: 'Compradores frecuentes',
      goals: ['promocion', 'fidelizacion'],
      why: `Tienen ${frequent} compras o más, por encima del 75 % de tus compradores.`,
      suggested_action:
        'Promoción de combos o un programa de puntos para premiar la frecuencia.',
      filter: {
        op: 'and',
        rules: [{ field: 'orders_count', cmp: 'gte', value: frequent }],
      },
    },
    {
      key: 'necesitan_atencion',
      name: 'Clientes que se enfrían',
      goals: ['reactivacion', 'promocion'],
      why: 'Actividad intermedia: ni recientes ni frecuentes (RFM Necesitan atención). Si no reciben nada, pasan a inactivos.',
      suggested_action: 'Promoción de temporada o novedades del catálogo.',
      filter: rfmFilter(['Necesitan atención']),
    },
    {
      key: 'sin_compras',
      name: 'Registrados sin compras',
      goals: ['promocion'],
      why: 'Están en tu base de clientes pero no han terminado ninguna compra.',
      suggested_action: 'Descuento de primera compra.',
      filter: {
        op: 'and',
        rules: [{ field: 'orders_count', cmp: 'eq', value: 0 }],
      },
    },
  ];
  return candidates;
}

interface OpportunityCard {
  id: number;
  title: string;
  amount: string | null;
  currency: string | null;
  probability: number | null;
  stage_id: number;
  stage?: { id: number; name: string } | null;
  customer?: { first_name?: string | null; last_name?: string | null } | null;
  owner?: { first_name?: string | null; last_name?: string | null } | null;
  expected_close_date: string | null;
  updated_at: Date | string;
}

function personName(
  person?: { first_name?: string | null; last_name?: string | null } | null,
): string | null {
  if (!person) return null;
  const name = [person.first_name, person.last_name]
    .filter(Boolean)
    .join(' ')
    .trim();
  return name || null;
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[mid]
    : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

/**
 * Whole days a date-only close date is past, against the civil day in the
 * earliest timezone (UTC-12), so a close date of "today" is never overdue in
 * any store, whatever its timezone.
 */
export function daysOverdue(dateOnly: string | null, now: Date): number {
  if (!dateOnly || !/^\d{4}-\d{2}-\d{2}$/.test(dateOnly)) return 0;
  if (!Number.isFinite(Date.parse(`${dateOnly}T00:00:00Z`))) return 0;
  const earliestToday = localDateString(now, EARLIEST_TIMEZONE);
  return Math.max(0, daysBetweenDateStrings(dateOnly, earliestToday));
}

/**
 * What is normal in a stage for one card: the median idle days of the OTHER
 * open cards of that stage (null when the card is alone), so a card never
 * sets its own bar.
 */
export function stageNormalExcluding(
  stageIdleDays: number[],
  ownIdleDays: number,
): number | null {
  const others = [...stageIdleDays];
  const index = others.indexOf(ownIdleDays);
  if (index >= 0) others.splice(index, 1);
  return others.length ? median(others) : null;
}

export interface OpportunityDiagnosis {
  stalled: boolean;
  far_above_normal: boolean;
  overdue_days: number;
  likely: boolean;
}

/** Pure classification of one open opportunity (exported for tests). */
export function diagnoseOpportunity(input: {
  idle_days: number;
  min_days: number;
  stage_normal_days: number | null;
  probability: number | null;
  expected_close_date: string | null;
  now: Date;
}): OpportunityDiagnosis {
  // `min_days` is an absolute floor: a lone card or a uniformly idle stage
  // is still stalled. The stage norm only ranks the worst first.
  const stalled = input.idle_days >= input.min_days;
  const overdue = daysOverdue(input.expected_close_date, input.now);
  return {
    stalled,
    far_above_normal:
      stalled &&
      input.stage_normal_days !== null &&
      input.idle_days >=
        Math.max(1, input.stage_normal_days) * STALLED_MEDIAN_FACTOR,
    overdue_days: overdue,
    likely:
      !stalled &&
      overdue === 0 &&
      (input.probability ?? 0) >= LIKELY_PROBABILITY,
  };
}

function suggestAction(
  diagnosis: OpportunityDiagnosis,
  row: { stage: string | null; idle_days: number },
): string {
  if (diagnosis.overdue_days > 0) {
    return 'La fecha de cierre esperada ya pasó: confirma con el cliente si sigue interesado y actualiza la fecha, o márcala perdida con su motivo.';
  }
  if (diagnosis.stalled) {
    return `Lleva ${row.idle_days} días quieta en "${row.stage ?? 'su etapa'}": agenda un seguimiento con el cliente (create_crm_task) y define el paso que la mueve de etapa.`;
  }
  return 'Prioriza el cierre: envía la propuesta o cotización final y agenda la llamada de cierre.';
}

export function createCrmInsightTools(
  deps: CrmInsightToolDeps,
): RegisteredTool[] {
  const { segmentQueryService, customersService, crmPipelineService } = deps;

  // ───────────── propose_crm_segments ─────────────
  const proposeCrmSegments: RegisteredTool = {
    name: 'propose_crm_segments',
    domain: CRM_TOOL_DOMAIN,
    version: '1',
    description:
      'Analiza cómo compran tus clientes y propone grupos listos para guardar como segmentos, con cuántos tendría cada uno, por qué, qué hacer con él y sus reglas. Úsala para «propón segmentos para una promoción» o «qué clientes puedo recuperar». No la uses para ver en qué grupo cae hoy cada cliente (get_customer_segments) ni los segmentos ya guardados (list_crm_segments). No tiene requisitos. No guarda nada; para crear el que elija el usuario llama save_crm_segment con su name y su filter sin cambiarlos. Devuelve hasta 6 propuestas (3 por defecto). Ejemplo: {"goal":"reactivacion"}',
    parameters: {
      type: 'object',
      properties: {
        goal: {
          type: 'string',
          enum: [...PROPOSAL_GOALS],
          description:
            'Para qué se quieren los segmentos: promocion, reactivacion (recuperar clientes), fidelizacion (premiar a los buenos) o todos (por defecto).',
        },
        limit: {
          type: 'integer',
          description: `Cuántas propuestas devolver (por defecto ${PROPOSALS_DEFAULT}, tope ${PROPOSALS_MAX}).`,
        },
      },
    },
    requiredPermissions: [CRM_PERMISSIONS.CUSTOMERS_READ],
    readOnly: true,
    discovery: {
      synonyms: [
        'proponer segmentos',
        'sugerir segmentos',
        'analizar clientes',
        'segmentos para promoción',
        'ideas de segmentos',
      ],
    },
    handler: async (args, context) => {
      const store = requireStoreId(context);
      if (!store.ok) return crmToolError(store.message, STORE_NEXT_STEP);
      const rawGoal = cleanString(args.goal)?.toLowerCase();
      const goal: ProposalGoal = PROPOSAL_GOALS.includes(rawGoal as ProposalGoal)
        ? (rawGoal as ProposalGoal)
        : 'todos';
      const limit = Math.min(
        toPositiveInt(args.limit) ?? PROPOSALS_DEFAULT,
        PROPOSALS_MAX,
      );
      const now = new Date();
      try {
        const grouped = (await customersService.getSegmentPopulationForAgent(
          rfmPeriodStart(now),
        )) as RfmGroupRow[];
        const scored = [...scoreRfmPopulation(grouped, now).values()];
        const spent = scored.map((row) => row.spent).sort((a, b) => a - b);
        const orders = scored.map((row) => row.orders).sort((a, b) => a - b);
        const candidates = buildSegmentCandidates({
          spentP75: quantile(spent, 0.75),
          ordersP75: quantile(orders, 0.75),
        }).filter((row) => goal === 'todos' || row.goals.includes(goal));

        // Sequential on purpose: each RFM rule re-scores the population, so
        // a parallel fan-out would compete for the connection pool.
        const sized: Array<{ candidate: SegmentCandidate; size: number }> = [];
        for (const candidate of candidates) {
          const resolved = await segmentQueryService.resolve(
            candidate.filter,
            now,
          );
          sized.push({
            candidate,
            size: await segmentQueryService.count(resolved),
          });
        }
        const proposals = sized
          .filter((row) => row.size > 0)
          .slice(0, limit)
          .map(({ candidate, size }) => ({
            key: candidate.key,
            name: candidate.name,
            size,
            why: candidate.why,
            suggested_action: candidate.suggested_action,
            filter: candidate.filter,
          }));

        if (!proposals.length) {
          return crmToolSuccess(
            'No hay segmentos con clientes para proponer todavía.',
            {
              goal,
              buyers_analyzed: scored.length,
              period_days: CRM_RFM_PERIOD_DAYS,
              proposals: [],
            },
            'Dile al usuario que aún no hay suficientes compras terminadas para proponer segmentos útiles; puede crear uno con sus propias reglas (save_crm_segment).',
          );
        }
        return crmToolSuccess(
          `${proposals.length} segmento(s) propuesto(s) a partir de ${scored.length} cliente(s) con compras en los últimos ${CRM_RFM_PERIOD_DAYS} días.`,
          {
            goal,
            buyers_analyzed: scored.length,
            period_days: CRM_RFM_PERIOD_DAYS,
            proposals,
          },
          'Muestra cada propuesta con su nombre, tamaño, explicación y acción sugerida, y pregunta cuál crear. Para crearla llama save_crm_segment con su name y su filter sin cambiarlo (pide confirmación).',
        );
      } catch (error) {
        return crmToolFailure(
          'analizar los clientes',
          error,
          'Consulta los grupos de clientes con get_customer_segments, o avisa al usuario que el análisis falló.',
        );
      }
    },
  };

  // ───────────── analyze_crm_opportunities ─────────────
  const analyzeCrmOpportunities: RegisteredTool = {
    name: 'analyze_crm_opportunities',
    domain: CRM_TOOL_DOMAIN,
    version: '1',
    description:
      'Revisa las oportunidades abiertas de un embudo de ventas y separa las estancadas, las de cierre vencido y las que más probablemente se cierren, cada una con la acción sugerida. Úsala para «qué negocios están quietos» o «qué hago con mis oportunidades». No la uses para ver totales por etapa (get_crm_pipeline) ni para listarlas o filtrarlas (list_crm_opportunities). Requiere un embudo de ventas, el principal si no indicas otro. Un vendedor solo ve las suyas y no modifica nada. Devuelve tres grupos con hasta 10 por grupo (máximo 25) y avisa si algo quedó recortado.',
    parameters: {
      type: 'object',
      properties: {
        pipeline_id: {
          type: 'integer',
          description:
            'Id del embudo (obtenlo con get_crm_pipeline). Por defecto, el principal.',
        },
        min_days: {
          type: 'integer',
          description: `Días sin movimiento desde los que una oportunidad abierta se considera estancada (por defecto ${STALLED_MIN_DAYS_DEFAULT}). Máximo ${STALLED_MIN_DAYS_MAX}. Primero salen las que más superan lo normal en su etapa.`,
        },
        limit: {
          type: 'integer',
          description: `Máximo de oportunidades por grupo (por defecto ${OPPORTUNITIES_DEFAULT}, tope ${OPPORTUNITIES_MAX}).`,
        },
      },
    },
    requiredPermissions: [CRM_PERMISSIONS.PIPELINE_READ],
    readOnly: true,
    discovery: {
      synonyms: [
        'oportunidades estancadas',
        'negocios quietos',
        'oportunidades en riesgo',
        'oportunidades por cerrar',
        'análisis del pipeline',
      ],
    },
    handler: async (args, context) => {
      const store = requireStoreId(context);
      if (!store.ok) return crmToolError(store.message, STORE_NEXT_STEP);
      const query = toValidatedDto(CrmOpportunitiesQueryDto, {
        pipeline_id: toPositiveInt(args.pipeline_id) ?? undefined,
        status: 'open',
      });
      if (!query.ok) {
        return crmToolError(
          query.message,
          'Toma el pipeline_id de get_crm_pipeline o no lo envíes.',
        );
      }
      const minDays = Math.min(
        toPositiveInt(args.min_days) ?? STALLED_MIN_DAYS_DEFAULT,
        STALLED_MIN_DAYS_MAX,
      );
      const limit = Math.min(
        toPositiveInt(args.limit) ?? OPPORTUNITIES_DEFAULT,
        OPPORTUNITIES_MAX,
      );
      const now = new Date();
      try {
        const board = await crmPipelineService.board(query.dto);
        const cards = (
          board.stages as Array<{ opportunities: unknown[] }>
        ).flatMap((stage) => stage.opportunities as OpportunityCard[]);

        const idle = (card: OpportunityCard) =>
          Math.max(
            0,
            Math.floor((now.getTime() - new Date(card.updated_at).getTime()) / DAY_MS),
          );
        const byStage = new Map<number, number[]>();
        for (const card of cards) {
          const list = byStage.get(card.stage_id) ?? [];
          list.push(idle(card));
          byStage.set(card.stage_id, list);
        }
        const stageMedians = new Map<number, number>();
        for (const [stageId, days] of byStage) {
          stageMedians.set(stageId, median(days));
        }

        const rows = cards.map((card) => {
          const idleDays = idle(card);
          const normal = stageNormalExcluding(
            byStage.get(card.stage_id) ?? [],
            idleDays,
          );
          const diagnosis = diagnoseOpportunity({
            idle_days: idleDays,
            min_days: minDays,
            stage_normal_days: normal,
            probability: card.probability,
            expected_close_date: card.expected_close_date,
            now,
          });
          const stage = card.stage?.name ?? null;
          return {
            diagnosis,
            amountValue: Number(card.amount ?? 0),
            row: {
              id: card.id,
              title: card.title,
              customer: personName(card.customer),
              owner: personName(card.owner),
              amount: card.amount,
              currency: card.currency,
              stage,
              probability: card.probability,
              days_without_movement: idleDays,
              normal_days_in_stage: normal,
              far_above_stage_normal: diagnosis.far_above_normal || undefined,
              expected_close_date: card.expected_close_date,
              days_overdue: diagnosis.overdue_days || undefined,
              suggested_action: suggestAction(diagnosis, {
                stage,
                idle_days: idleDays,
              }),
            },
          };
        });

        const pick = (
          predicate: (row: (typeof rows)[number]) => boolean,
          order: (a: (typeof rows)[number], b: (typeof rows)[number]) => number,
        ) => {
          const all = rows.filter(predicate).sort(order);
          return { total: all.length, items: all.slice(0, limit).map((r) => r.row) };
        };
        const stalled = pick(
          (r) => r.diagnosis.stalled,
          (a, b) =>
            Number(b.diagnosis.far_above_normal) -
              Number(a.diagnosis.far_above_normal) ||
            b.row.days_without_movement - a.row.days_without_movement ||
            b.amountValue - a.amountValue,
        );
        const atRisk = pick(
          (r) => r.diagnosis.overdue_days > 0,
          (a, b) =>
            b.diagnosis.overdue_days - a.diagnosis.overdue_days ||
            b.amountValue - a.amountValue,
        );
        const likely = pick(
          (r) => r.diagnosis.likely,
          (a, b) =>
            (b.row.probability ?? 0) - (a.row.probability ?? 0) ||
            b.amountValue - a.amountValue,
        );

        return crmToolSuccess(
          `${cards.length} oportunidad(es) abierta(s) en "${board.pipeline.name}": ${stalled.total} estancada(s), ${atRisk.total} en riesgo y ${likely.total} con buena probabilidad de cierre.`,
          {
            pipeline: board.pipeline,
            open_opportunities: cards.length,
            stalled_min_days: minDays,
            likely_min_probability: LIKELY_PROBABILITY,
            stage_norms: [...stageMedians.entries()].map(([stageId, normal]) => ({
              stage_id: stageId,
              stage:
                cards.find((card) => card.stage_id === stageId)?.stage?.name ??
                null,
              open: byStage.get(stageId)?.length ?? 0,
              normal_days_in_stage: normal,
            })),
            stalled: stalled.items,
            at_risk: atRisk.items,
            likely_to_close: likely.items,
            truncated:
              board.truncated ||
              stalled.total > limit ||
              atRisk.total > limit ||
              likely.total > limit,
            note: `Estancada = ${minDays} días o más sin movimiento. Los días sin movimiento se cuentan desde el último cambio de la oportunidad (etapa, monto, responsable o posición en el tablero). "Normal" es la mediana de las demás oportunidades abiertas de esa etapa; las que la superan ${STALLED_MEDIAN_FACTOR} veces salen primero. "Probable" = etapa con ${LIKELY_PROBABILITY} % de probabilidad o más y fecha de cierre al día.`,
          },
          cards.length
            ? 'Muestra cada grupo como tabla con su acción sugerida. Para actuar: create_crm_task (seguimiento), move_crm_opportunity o set_crm_opportunity_result; todas piden confirmación.'
            : 'No hay oportunidades abiertas en este pipeline: díselo al usuario.',
        );
      } catch (error) {
        return crmToolFailure(
          'analizar las oportunidades',
          error,
          'Consulta los embudos disponibles con get_crm_pipeline y repite con uno de esos pipeline_id, o sin él.',
        );
      }
    },
  };

  return [proposeCrmSegments, analyzeCrmOpportunities];
}
