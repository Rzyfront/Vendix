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
/** An opportunity is stalled past this multiple of its stage's median. */
const STALLED_MEDIAN_FACTOR = 1.5;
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
            why: `Han gastado ${formatMoney(highSpend)} o más (el 25 % que más gasta) y no compran hace más de ${DORMANT_DAYS} días.`,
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
 * Whole days a date-only close date is past, counted from the end of that
 * day in the earliest timezone (UTC-12), so a close date of "today" is
 * never overdue in any store, whatever its timezone.
 */
export function daysOverdue(dateOnly: string | null, now: Date): number {
  if (!dateOnly || !/^\d{4}-\d{2}-\d{2}$/.test(dateOnly)) return 0;
  const endOfDay = Date.parse(`${dateOnly}T23:59:59.999-12:00`);
  if (!Number.isFinite(endOfDay) || now.getTime() <= endOfDay) return 0;
  return Math.floor((now.getTime() - endOfDay) / DAY_MS) + 1;
}

export interface OpportunityDiagnosis {
  stalled: boolean;
  overdue_days: number;
  likely: boolean;
}

/** Pure classification of one open opportunity (exported for tests). */
export function diagnoseOpportunity(input: {
  idle_days: number;
  stage_threshold: number;
  probability: number | null;
  expected_close_date: string | null;
  now: Date;
}): OpportunityDiagnosis {
  const stalled = input.idle_days >= input.stage_threshold;
  const overdue = daysOverdue(input.expected_close_date, input.now);
  return {
    stalled,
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
      'Analiza los clientes de la tienda (RFM: qué tan reciente, qué tan seguido y cuánto compran; gasto, número de compras y última compra) y PROPONE segmentos CRM listos para crear, cada uno con su explicación, su tamaño real (cuántos clientes tendría hoy), una acción sugerida y el filtro exacto. No guarda nada. Úsala para "analiza mis clientes y propón segmentos para una promoción", "qué grupos de clientes me sirven para reactivar", "propón segmentos". Para crear el que elija el usuario, llama save_crm_segment con su name y su filter tal cual.',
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
      if (!store.ok) return crmToolError(store.message);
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

        const sized = await Promise.all(
          candidates.map(async (candidate) => {
            const resolved = await segmentQueryService.resolve(
              candidate.filter,
              now,
            );
            return {
              candidate,
              size: await segmentQueryService.count(resolved),
            };
          }),
        );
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
        return crmToolFailure('analizar los clientes', error);
      }
    },
  };

  // ───────────── analyze_crm_opportunities ─────────────
  const analyzeCrmOpportunities: RegisteredTool = {
    name: 'analyze_crm_opportunities',
    domain: CRM_TOOL_DOMAIN,
    version: '1',
    description:
      'Analiza las oportunidades ABIERTAS de un pipeline del CRM y señala: estancadas (llevan más días sin movimiento de lo normal en su etapa), en riesgo (su fecha de cierre esperada ya pasó) y con más probabilidad de cerrarse (etapa con probabilidad alta y al día), cada una con la acción sugerida. Úsala para "qué oportunidades están estancadas", "qué negocios están en riesgo", "cuáles están por cerrarse", "qué hago con mis oportunidades". Un vendedor solo ve las suyas. No modifica nada.',
    parameters: {
      type: 'object',
      properties: {
        pipeline_id: {
          type: 'integer',
          description:
            'Id del pipeline (obtenlo con get_crm_pipeline). Por defecto, el principal.',
        },
        min_days: {
          type: 'integer',
          description: `Días mínimos sin movimiento para considerarla estancada (por defecto ${STALLED_MIN_DAYS_DEFAULT}). El umbral real por etapa es el mayor entre este valor y 1,5 veces lo normal en esa etapa.`,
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
      if (!store.ok) return crmToolError(store.message);
      const query = toValidatedDto(CrmOpportunitiesQueryDto, {
        pipeline_id: toPositiveInt(args.pipeline_id) ?? undefined,
        status: 'open',
      });
      if (!query.ok) return crmToolError(query.message);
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
        const stageNorms = new Map<number, { median: number; threshold: number }>();
        for (const [stageId, days] of byStage) {
          const normal = median(days);
          stageNorms.set(stageId, {
            median: normal,
            threshold: Math.max(
              minDays,
              Math.ceil(normal * STALLED_MEDIAN_FACTOR),
            ),
          });
        }

        const rows = cards.map((card) => {
          const idleDays = idle(card);
          const norm = stageNorms.get(card.stage_id)!;
          const diagnosis = diagnoseOpportunity({
            idle_days: idleDays,
            stage_threshold: norm.threshold,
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
              normal_days_in_stage: norm.median,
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
            stage_norms: [...stageNorms.entries()].map(([stageId, norm]) => ({
              stage_id: stageId,
              stage:
                cards.find((card) => card.stage_id === stageId)?.stage?.name ??
                null,
              open: byStage.get(stageId)?.length ?? 0,
              normal_days_in_stage: norm.median,
              stalled_after_days: norm.threshold,
            })),
            stalled: stalled.items,
            at_risk: atRisk.items,
            likely_to_close: likely.items,
            truncated:
              board.truncated ||
              stalled.total > limit ||
              atRisk.total > limit ||
              likely.total > limit,
            note: 'Los días sin movimiento se cuentan desde el último cambio de la oportunidad (etapa, monto, responsable o posición en el tablero). "Normal" es la mediana de las oportunidades abiertas de esa etapa.',
          },
          cards.length
            ? 'Muestra cada grupo como tabla con su acción sugerida. Para actuar: create_crm_task (seguimiento), move_crm_opportunity o set_crm_opportunity_result; todas piden confirmación.'
            : 'No hay oportunidades abiertas en este pipeline: díselo al usuario.',
        );
      } catch (error) {
        return crmToolFailure('analizar las oportunidades', error);
      }
    },
  };

  return [proposeCrmSegments, analyzeCrmOpportunities];
}
