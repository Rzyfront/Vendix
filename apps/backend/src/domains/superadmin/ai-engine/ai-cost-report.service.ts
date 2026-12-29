import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import { hashTraceValue } from '../../../ai-engine/observability/agent-trace.service';

/** Default window of the cost report. */
export const COST_REPORT_DEFAULT_DAYS = 30;
/** Widest window the report accepts (aggregates only, never rows). */
export const COST_REPORT_MAX_DAYS = 366;
/** Rows per breakdown; the totals always cover the whole range. */
export const COST_REPORT_ROW_LIMIT = 200;
const DAY_MS = 24 * 60 * 60 * 1000;

export const UNKNOWN_TOOL_LABEL = 'Herramienta no identificada';

/** One line of any breakdown: calls, tokens and internal USD cost. */
export interface AICostRow {
  key: string;
  label: string;
  detail: string | null;
  calls: number;
  total_tokens: number;
  cost_usd: number;
  /** Calls with tokens, or voice, but no known price (cost 0): the cost is understated. */
  unpriced_calls: number;
}

export interface AICostTotals {
  calls: number;
  prompt_tokens: number;
  completion_tokens: number;
  cache_tokens: number;
  total_tokens: number;
  cost_usd: number;
  unpriced_calls: number;
}

export interface AICostReport {
  date_from: string;
  date_to: string;
  totals: AICostTotals;
  by_store: AICostRow[];
  by_model: AICostRow[];
  by_tool: AICostRow[];
  by_agent: AICostRow[];
  by_flow: AICostRow[];
}

interface SqlRow {
  key: string | number | null;
  label?: string | null;
  detail?: string | null;
  calls: bigint | number | null;
  total_tokens: bigint | number | null;
  cost_usd: number | string | null;
  unpriced_calls: bigint | number | null;
}

interface SqlTotals {
  calls: bigint | number | null;
  prompt_tokens: bigint | number | null;
  completion_tokens: bigint | number | null;
  cache_tokens: bigint | number | null;
  cost_usd: number | string | null;
  unpriced_calls: bigint | number | null;
}

const TOKENS = Prisma.sql`(l.prompt_tokens + l.completion_tokens + l.cache_read_tokens + l.cache_creation_tokens)`;
/**
 * Voice is billed per character: its rows never have tokens, so a delivered
 * audio with cost 0 is one whose price is missing (QUI-1474).
 */
const IS_SPOKEN = Prisma.sql`(l.status = 'success' AND (
  l.config_id IN (SELECT id FROM ai_engine_configs WHERE model_type = 'speech')
  OR l.app_key IN (SELECT key FROM ai_engine_applications WHERE model_type = 'speech')))`;
const UNPRICED = Prisma.sql`COUNT(*) FILTER (WHERE l.cost_usd = 0 AND (${TOKENS} > 0 OR ${IS_SPOKEN}))`;
const ROW_AGGREGATES = Prisma.sql`
  COUNT(*) AS calls,
  COALESCE(SUM(${TOKENS}), 0) AS total_tokens,
  COALESCE(SUM(l.cost_usd), 0)::float8 AS cost_usd,
  ${UNPRICED} AS unpriced_calls`;
const ROW_ORDER = Prisma.sql`ORDER BY cost_usd DESC, total_tokens DESC LIMIT ${COST_REPORT_ROW_LIMIT}`;

/**
 * T5 (S7, R21, R27): what AI cost the platform in a date range, internal to
 * super admin. Source: `ai_engine_logs` (every engine call, with the
 * provider-billed or config-priced `cost_usd`) and `workflow_ai_usage` for the
 * per-flow view (the engine log does not know the flow). By tool = the AI
 * calls a tool made while it ran (`tool_call_id` → the `tool` trace span, whose
 * hashed name is resolved against the live tool registry).
 */
@Injectable()
export class AICostReportService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly toolRegistry: AIToolRegistry,
  ) {}

  async getReport(filter: {
    date_from?: Date;
    date_to?: Date;
  }): Promise<AICostReport> {
    const { from, to } = costReportRange(filter.date_from, filter.date_to);
    const range = Prisma.sql`l.created_at >= ${from} AND l.created_at <= ${to}`;

    const [totals, byStore, byModel, byTool, byAgent, byFlow] =
      await Promise.all([
        this.prisma.$queryRaw<SqlTotals[]>(Prisma.sql`
          /* cost-report:totals */
          SELECT COUNT(*) AS calls,
                 COALESCE(SUM(l.prompt_tokens), 0) AS prompt_tokens,
                 COALESCE(SUM(l.completion_tokens), 0) AS completion_tokens,
                 COALESCE(SUM(l.cache_read_tokens + l.cache_creation_tokens), 0) AS cache_tokens,
                 COALESCE(SUM(l.cost_usd), 0)::float8 AS cost_usd,
                 ${UNPRICED} AS unpriced_calls
            FROM ai_engine_logs l
           WHERE ${range}`),
        this.prisma.$queryRaw<SqlRow[]>(Prisma.sql`
          /* cost-report:store */
          SELECT l.store_id AS key, s.name AS label, o.name AS detail,
                 ${ROW_AGGREGATES}
            FROM ai_engine_logs l
            LEFT JOIN stores s ON s.id = l.store_id
            LEFT JOIN organizations o ON o.id = s.organization_id
           WHERE ${range}
           GROUP BY l.store_id, s.name, o.name
           ${ROW_ORDER}`),
        this.prisma.$queryRaw<SqlRow[]>(Prisma.sql`
          /* cost-report:model */
          SELECT l.model AS key, ${ROW_AGGREGATES}
            FROM ai_engine_logs l
           WHERE ${range}
           GROUP BY l.model
           ${ROW_ORDER}`),
        this.prisma.$queryRaw<SqlRow[]>(Prisma.sql`
          /* cost-report:tool */
          SELECT t.tool_name_hash AS key, ${ROW_AGGREGATES}
            FROM ai_engine_logs l
            LEFT JOIN LATERAL (
              SELECT sp.attributes->>'tool_name_hash' AS tool_name_hash
                FROM ai_agent_trace_spans sp
               WHERE sp.trace_id = l.trace_id
                 AND sp.tool_call_id = l.tool_call_id
                 AND sp.kind = 'tool'
               LIMIT 1
            ) t ON TRUE
           WHERE ${range}
             AND l.tool_call_id IS NOT NULL
           GROUP BY t.tool_name_hash
           ${ROW_ORDER}`),
        this.prisma.$queryRaw<SqlRow[]>(Prisma.sql`
          /* cost-report:agent */
          SELECT l.app_key AS key, a.name AS label, ${ROW_AGGREGATES}
            FROM ai_engine_logs l
            LEFT JOIN ai_engine_applications a ON a.key = l.app_key
           WHERE ${range}
           GROUP BY l.app_key, a.name
           ${ROW_ORDER}`),
        this.prisma.$queryRaw<SqlRow[]>(Prisma.sql`
          /* cost-report:flow */
          SELECT w.definition_id AS key, d.name AS label, s.name AS detail,
                 COUNT(*) AS calls,
                 COALESCE(SUM(w.total_tokens), 0) AS total_tokens,
                 COALESCE(SUM(w.cost_usd), 0)::float8 AS cost_usd,
                 COUNT(*) FILTER (WHERE w.cost_usd = 0 AND w.total_tokens > 0) AS unpriced_calls
            FROM workflow_ai_usage w
            LEFT JOIN workflow_definitions d ON d.id = w.definition_id
            LEFT JOIN stores s ON s.id = w.store_id
           WHERE w.created_at >= ${from} AND w.created_at <= ${to}
             AND w.status <> 'skipped_quota'
           GROUP BY w.definition_id, d.name, s.name
           ORDER BY cost_usd DESC, total_tokens DESC
           LIMIT ${COST_REPORT_ROW_LIMIT}`),
      ]);

    const toolNames = this.toolNamesByHash();
    return {
      date_from: from.toISOString(),
      date_to: to.toISOString(),
      totals: toTotals(totals[0]),
      by_store: byStore.map((r) =>
        toRow(r, r.label ?? (r.key === null ? 'Plataforma (sin tienda)' : `Tienda #${r.key}`)),
      ),
      by_model: byModel.map((r) => toRow(r, r.key === null ? 'Sin modelo' : String(r.key))),
      by_tool: byTool.map((r) =>
        toRow(
          r,
          (r.key !== null && toolNames.get(String(r.key))) || UNKNOWN_TOOL_LABEL,
        ),
      ),
      by_agent: byAgent.map((r) =>
        toRow(r, r.label ?? (r.key === null ? 'Sin app' : String(r.key)), r.key === null ? null : String(r.key)),
      ),
      by_flow: byFlow.map((r) =>
        toRow(r, r.label ?? (r.key === null ? 'Sin flujo' : `Flujo #${r.key}`)),
      ),
    };
  }

  /** The trace stores only `sha256(tool name)`; the registry gives it back. */
  private toolNamesByHash(): Map<string, string> {
    const names = new Map<string, string>();
    for (const tool of this.toolRegistry.getAll())
      names.set(hashTraceValue(tool.name), tool.name);
    for (const [oldName, newName] of Object.entries(
      this.toolRegistry.getAliases(),
    ))
      if (!names.has(hashTraceValue(oldName)))
        names.set(hashTraceValue(oldName), newName);
    return names;
  }
}

/**
 * Valid `[from, to]` of the report: default last {@link COST_REPORT_DEFAULT_DAYS}
 * days; a range wider than {@link COST_REPORT_MAX_DAYS} is clamped from `to`.
 */
export function costReportRange(
  dateFrom?: Date,
  dateTo?: Date,
  now = new Date(),
): { from: Date; to: Date } {
  const valid = (d?: Date) =>
    d instanceof Date && !Number.isNaN(d.getTime()) ? d : undefined;
  const to = valid(dateTo) ?? now;
  let from =
    valid(dateFrom) ?? new Date(to.getTime() - COST_REPORT_DEFAULT_DAYS * DAY_MS);
  if (from.getTime() > to.getTime())
    from = new Date(to.getTime() - COST_REPORT_DEFAULT_DAYS * DAY_MS);
  const earliest = to.getTime() - COST_REPORT_MAX_DAYS * DAY_MS;
  if (from.getTime() < earliest) from = new Date(earliest);
  return { from, to };
}

const num = (value: unknown): number => {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
};
const usd = (value: unknown): number => Number(num(value).toFixed(6));

function toTotals(row: SqlTotals | undefined): AICostTotals {
  const prompt = num(row?.prompt_tokens);
  const completion = num(row?.completion_tokens);
  const cache = num(row?.cache_tokens);
  return {
    calls: num(row?.calls),
    prompt_tokens: prompt,
    completion_tokens: completion,
    cache_tokens: cache,
    total_tokens: prompt + completion + cache,
    cost_usd: usd(row?.cost_usd),
    unpriced_calls: num(row?.unpriced_calls),
  };
}

function toRow(row: SqlRow, label: string, detail?: string | null): AICostRow {
  return {
    key: row.key === null || row.key === undefined ? '' : String(row.key),
    label,
    detail: detail !== undefined ? detail : (row.detail ?? null),
    calls: num(row.calls),
    total_tokens: num(row.total_tokens),
    cost_usd: usd(row.cost_usd),
    unpriced_calls: num(row.unpriced_calls),
  };
}
