import { PATH_METADATA, METHOD_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { hashTraceValue } from '../../../ai-engine/observability/agent-trace.service';
import {
  AICostReportService,
  COST_REPORT_MAX_DAYS,
  UNKNOWN_TOOL_LABEL,
  costReportRange,
} from './ai-cost-report.service';
import { AIEngineController } from './ai-engine.controller';
import { ROLES_KEY } from '../../auth/decorators/roles.decorator';
import { UserRole } from '../../auth/enums/user-role.enum';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Returns the canned rows of the query whose `/* cost-report:<name> *\/` marker matches. */
function build(rows: Record<string, unknown[]>) {
  const sqls: Record<string, { text: string; values: unknown[] }> = {};
  const $queryRaw = jest.fn(async (sql: { strings: string[]; values: unknown[] }) => {
    const text = sql.strings.join('?');
    const name = /cost-report:(\w+)/.exec(text)?.[1] ?? 'unknown';
    sqls[name] = { text, values: sql.values };
    return rows[name] ?? [];
  });
  const registry = {
    getAll: jest.fn(() => [{ name: 'generate_product_description' }, { name: 'create_product' }]),
    getAliases: jest.fn(() => ({ old_describe_product: 'generate_product_description' })),
  };
  const service = new AICostReportService({ $queryRaw } as any, registry as any);
  return { service, $queryRaw, sqls };
}

describe('AICostReportService (T5, R21, R27)', () => {
  it('devuelve totales y desglose general, por tienda, modelo, herramienta, agente y flujo', async () => {
    const { service } = build({
      totals: [
        {
          calls: 12n,
          prompt_tokens: 9000n,
          completion_tokens: 1000n,
          cache_tokens: 500n,
          cost_usd: 0.0123456789,
          unpriced_calls: 2n,
        },
      ],
      store: [
        { key: 3, label: 'Tienda Centro', detail: 'Tech Solutions', calls: 10n, total_tokens: 8000n, cost_usd: '0.01', unpriced_calls: 0n },
        { key: null, label: null, detail: null, calls: 2n, total_tokens: 2500n, cost_usd: 0, unpriced_calls: 2n },
      ],
      model: [
        { key: 'deepseek/deepseek-v4-flash', calls: 11n, total_tokens: 9000n, cost_usd: 0.012, unpriced_calls: 0n },
        { key: null, calls: 1n, total_tokens: 0n, cost_usd: 0, unpriced_calls: 0n },
      ],
      tool: [
        { key: hashTraceValue('generate_product_description'), calls: 3n, total_tokens: 1200n, cost_usd: 0.002, unpriced_calls: 0n },
        { key: hashTraceValue('old_describe_product'), calls: 1n, total_tokens: 100n, cost_usd: 0.0001, unpriced_calls: 0n },
        { key: null, calls: 1n, total_tokens: 50n, cost_usd: 0, unpriced_calls: 1n },
      ],
      agent: [
        { key: 'vex_agent', label: 'Vex', calls: 8n, total_tokens: 7000n, cost_usd: 0.009, unpriced_calls: 0n },
        { key: 'tool_search_probe', label: null, calls: 1n, total_tokens: 40n, cost_usd: 0, unpriced_calls: 1n },
      ],
      flow: [
        { key: 7, label: 'Clasificar pedidos', detail: 'Tienda Centro', calls: 2n, total_tokens: 900n, cost_usd: 0.0007, unpriced_calls: 0n },
        { key: null, label: null, detail: 'Tienda Centro', calls: 1n, total_tokens: 30n, cost_usd: 0, unpriced_calls: 1n },
      ],
    });

    const report = await service.getReport({
      date_from: new Date('2026-11-01T05:00:00.000Z'),
      date_to: new Date('2026-12-01T04:59:59.999Z'),
    });

    expect(report.date_from).toBe('2026-11-01T05:00:00.000Z');
    expect(report.date_to).toBe('2026-12-01T04:59:59.999Z');
    expect(report.totals).toEqual({
      calls: 12,
      prompt_tokens: 9000,
      completion_tokens: 1000,
      cache_tokens: 500,
      total_tokens: 10500,
      cost_usd: 0.012346,
      unpriced_calls: 2,
    });
    expect(report.by_store).toEqual([
      { key: '3', label: 'Tienda Centro', detail: 'Tech Solutions', calls: 10, total_tokens: 8000, cost_usd: 0.01, unpriced_calls: 0 },
      { key: '', label: 'Plataforma (sin tienda)', detail: null, calls: 2, total_tokens: 2500, cost_usd: 0, unpriced_calls: 2 },
    ]);
    expect(report.by_model.map((r) => r.label)).toEqual(['deepseek/deepseek-v4-flash', 'Sin modelo']);
    expect(report.by_tool.map((r) => [r.label, r.calls, r.cost_usd])).toEqual([
      ['generate_product_description', 3, 0.002],
      ['generate_product_description', 1, 0.0001],
      [UNKNOWN_TOOL_LABEL, 1, 0],
    ]);
    expect(report.by_agent.map((r) => [r.label, r.detail])).toEqual([
      ['Vex', 'vex_agent'],
      ['tool_search_probe', 'tool_search_probe'],
    ]);
    expect(report.by_flow.map((r) => [r.label, r.detail, r.calls])).toEqual([
      ['Clasificar pedidos', 'Tienda Centro', 2],
      ['Sin flujo', 'Tienda Centro', 1],
    ]);
  });

  it('agrega en SQL sobre el rango pedido: logs del motor para todo, workflow_ai_usage para flujos', async () => {
    const { service, sqls } = build({});
    const from = new Date('2026-11-01T00:00:00.000Z');
    const to = new Date('2026-11-30T23:59:59.999Z');
    const report = await service.getReport({ date_from: from, date_to: to });

    for (const name of ['totals', 'store', 'model', 'tool', 'agent'])
      expect(sqls[name].text).toContain('FROM ai_engine_logs l');
    expect(sqls.tool.text).toContain("sp.kind = 'tool'");
    expect(sqls.tool.text).toContain('sp.tool_call_id = l.tool_call_id');
    expect(sqls.tool.text).toContain('l.tool_call_id IS NOT NULL');
    expect(sqls.flow.text).toContain('FROM workflow_ai_usage w');
    expect(sqls.flow.text).toContain("w.status <> 'skipped_quota'");
    expect(sqls.flow.values).toEqual(expect.arrayContaining([from, to]));
    expect(sqls.totals.values).toEqual(expect.arrayContaining([from, to]));
    // Empty range: zeros, never a crash.
    expect(report.totals).toMatchObject({ calls: 0, total_tokens: 0, cost_usd: 0 });
    expect(report.by_store).toEqual([]);
  });

  it('cuenta sin precio la voz entregada con costo cero, que nunca tiene tokens (QUI-1474)', async () => {
    const { service, sqls } = build({});
    await service.getReport({});
    for (const name of ['totals', 'store', 'model', 'tool', 'agent']) {
      const text = sqls[name].text.replace(/\s+/g, ' ');
      expect(text).toMatch(/FILTER \(WHERE l\.cost_usd = 0 AND \(.+ > 0 OR \(l\.status = 'success'/);
      expect(text).toContain("FROM ai_engine_configs WHERE model_type = 'speech'");
      expect(text).toContain("FROM ai_engine_applications WHERE model_type = 'speech'");
    }
  });

  describe('costReportRange', () => {
    const now = new Date('2026-12-02T12:00:00.000Z');

    it('sin fechas cubre los últimos 30 días', () => {
      const { from, to } = costReportRange(undefined, undefined, now);
      expect(to).toEqual(now);
      expect(to.getTime() - from.getTime()).toBe(30 * DAY_MS);
    });

    it(`recorta un rango mayor a ${COST_REPORT_MAX_DAYS} días desde la fecha final`, () => {
      const { from, to } = costReportRange(new Date('2020-01-01T00:00:00.000Z'), now, now);
      expect(to.getTime() - from.getTime()).toBe(COST_REPORT_MAX_DAYS * DAY_MS);
    });

    it('un inicio posterior al final vuelve a los 30 días', () => {
      const { from, to } = costReportRange(new Date('2027-01-01T00:00:00.000Z'), now, now);
      expect(to.getTime() - from.getTime()).toBe(30 * DAY_MS);
    });
  });
});

describe('AIEngineController cost-report (T5)', () => {
  it('es un GET de solo lectura en superadmin/ai-engine/cost-report, solo super admin', () => {
    const handler = AIEngineController.prototype.getCostReport;
    expect(Reflect.getMetadata(PATH_METADATA, AIEngineController)).toBe('superadmin/ai-engine');
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe('cost-report');
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(RequestMethod.GET);
    expect(Reflect.getMetadata(ROLES_KEY, AIEngineController)).toEqual([UserRole.SUPER_ADMIN]);
  });

  it('pasa el rango al servicio y devuelve el reporte', async () => {
    const report = { totals: {} };
    const costs = { getReport: jest.fn().mockResolvedValue(report) };
    const responses = { success: jest.fn((data, message) => ({ data, message })) };
    const controller = new AIEngineController({} as any, {} as any, responses as any, costs as any, {} as any, {} as any);
    const res: any = await controller.getCostReport({
      date_from: '2026-11-01T05:00:00.000Z',
      date_to: '2026-12-01T04:59:59.999Z',
    });
    expect(costs.getReport).toHaveBeenCalledWith({
      date_from: new Date('2026-11-01T05:00:00.000Z'),
      date_to: new Date('2026-12-01T04:59:59.999Z'),
    });
    expect(res.data).toBe(report);
    await controller.getCostReport({});
    expect(costs.getReport).toHaveBeenLastCalledWith({ date_from: undefined, date_to: undefined });
  });
});
