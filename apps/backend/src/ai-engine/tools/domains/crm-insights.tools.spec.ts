import {
  buildSegmentCandidates,
  createCrmInsightTools,
  daysOverdue,
  diagnoseOpportunity,
  quantile,
  roundThreshold,
} from './crm-insights.tools';
import { parseSegmentFilter } from '../../../domains/store/customers/crm/segments/segment-filter.compiler';

const DAY = 86_400_000;
const NOW = new Date('2026-12-06T15:00:00Z');

function daysAgo(days: number): Date {
  return new Date(NOW.getTime() - days * DAY);
}

function setup() {
  const customersService = {
    getSegmentPopulationForAgent: jest.fn().mockResolvedValue([
      { customer_id: 1, _count: { _all: 8 }, _sum: { grand_total: 2_400_000 }, _max: { created_at: daysAgo(3) } },
      { customer_id: 2, _count: { _all: 1 }, _sum: { grand_total: 90_000 }, _max: { created_at: daysAgo(200) } },
      { customer_id: 3, _count: { _all: 3 }, _sum: { grand_total: 650_000 }, _max: { created_at: daysAgo(90) } },
      { customer_id: 4, _count: { _all: 2 }, _sum: { grand_total: 120_000 }, _max: { created_at: daysAgo(10) } },
    ]),
  };
  const sizes = new Map<string, number>();
  const segmentQueryService = {
    resolve: jest.fn(async (filter: unknown) => ({ filter })),
    count: jest.fn(async ({ filter }: { filter: unknown }) =>
      sizes.get(JSON.stringify(filter)) ?? 4,
    ),
  };
  const crmPipelineService = { board: jest.fn() };
  const tools = createCrmInsightTools({
    customersService: customersService as any,
    segmentQueryService: segmentQueryService as any,
    crmPipelineService: crmPipelineService as any,
  });
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  return { customersService, segmentQueryService, crmPipelineService, byName, sizes };
}

const ctx = { store_id: 7, user_id: 1 } as any;

beforeEach(() => {
  jest.useFakeTimers().setSystemTime(NOW);
});
afterEach(() => jest.useRealTimers());

describe('helpers', () => {
  it('quantile y umbral legible', () => {
    expect(quantile([1, 2, 3, 4], 0.75)).toBe(3);
    expect(quantile([], 0.75)).toBe(0);
    expect(roundThreshold(653_210)).toBe(650_000);
    expect(roundThreshold(0)).toBe(0);
  });

  it('una fecha de cierre de hoy nunca está vencida; la de antier sí', () => {
    expect(daysOverdue('2026-12-06', NOW)).toBe(0);
    expect(daysOverdue('2026-12-05', NOW)).toBe(1);
    expect(daysOverdue('2026-12-04', NOW)).toBe(2);
    expect(daysOverdue('2026-12-10', NOW)).toBe(0);
    expect(daysOverdue(null, NOW)).toBe(0);
  });

  it('clasifica estancada, en riesgo y probable', () => {
    expect(
      diagnoseOpportunity({ idle_days: 20, min_days: 10, stage_normal_days: 5, probability: 80, expected_close_date: null, now: NOW }),
    ).toEqual({ stalled: true, far_above_normal: true, overdue_days: 0, likely: false });
    expect(
      diagnoseOpportunity({ idle_days: 2, min_days: 10, stage_normal_days: null, probability: 80, expected_close_date: null, now: NOW }).likely,
    ).toBe(true);
    expect(
      diagnoseOpportunity({ idle_days: 2, min_days: 10, stage_normal_days: null, probability: 80, expected_close_date: '2026-11-20', now: NOW }),
    ).toEqual(expect.objectContaining({ likely: false, overdue_days: expect.any(Number) }));
  });

  it('los filtros propuestos pasan el parser real de segmentos (save_crm_segment los acepta)', () => {
    for (const stats of [
      { spentP75: 650_000, ordersP75: 3 },
      { spentP75: 0, ordersP75: 0 },
    ]) {
      for (const candidate of buildSegmentCandidates(stats)) {
        expect(() => parseSegmentFilter(candidate.filter)).not.toThrow();
      }
    }
  });
});

describe('propose_crm_segments', () => {
  it('propone segmentos con tamaño real, explicación y filtro listo para save_crm_segment', async () => {
    const { byName, segmentQueryService } = setup();
    const raw = await byName.get('propose_crm_segments')!.handler!({ goal: 'promocion', limit: 3 }, ctx);
    const out = JSON.parse(raw as string);
    expect(out.error).toBeUndefined();
    expect(out.data.proposals).toHaveLength(3);
    for (const proposal of out.data.proposals) {
      expect(proposal.size).toBe(4);
      expect(proposal.why).toEqual(expect.any(String));
      expect(proposal.filter.rules.length).toBeGreaterThan(0);
    }
    expect(out.data.buyers_analyzed).toBe(4);
    expect(segmentQueryService.count).toHaveBeenCalled();
    expect(out.next_step).toContain('save_crm_segment');
  });

  it('descarta las propuestas sin clientes', async () => {
    const { byName, sizes } = setup();
    const vip = buildSegmentCandidates({ spentP75: 0, ordersP75: 0 })[0];
    sizes.set(JSON.stringify(vip.filter), 0);
    const out = JSON.parse(
      (await byName.get('propose_crm_segments')!.handler!({ goal: 'fidelizacion', limit: 6 }, ctx)) as string,
    );
    expect(out.data.proposals.map((p: { key: string }) => p.key)).not.toContain('vip');
  });

  it('sin tienda en contexto responde una negativa clara', async () => {
    const { byName } = setup();
    const out = JSON.parse((await byName.get('propose_crm_segments')!.handler!({}, {} as any)) as string);
    expect(out.error).toContain('tienda');
  });
});

describe('analyze_crm_opportunities', () => {
  function card(id: number, stageId: number, idle: number, extra: Record<string, unknown> = {}) {
    return {
      id,
      title: `Op ${id}`,
      amount: '1000000.00',
      currency: 'COP',
      probability: stageId === 2 ? 80 : 20,
      stage_id: stageId,
      stage: { id: stageId, name: stageId === 2 ? 'Negociación' : 'Contacto' },
      customer: { first_name: 'Ana', last_name: `Cliente ${id}` },
      owner: null,
      expected_close_date: null,
      updated_at: daysAgo(idle),
      ...extra,
    };
  }

  it('señala estancadas, en riesgo y probables usando el tablero abierto del servicio', async () => {
    const { byName, crmPipelineService } = setup();
    crmPipelineService.board.mockResolvedValue({
      pipeline: { id: 1, name: 'Ventas', is_default: true },
      truncated: false,
      stages: [
        { id: 1, opportunities: [card(1, 1, 3), card(2, 1, 4), card(3, 1, 30)] },
        { id: 2, opportunities: [card(4, 2, 1), card(5, 2, 2, { expected_close_date: '2026-11-25' })] },
      ],
    });
    const out = JSON.parse(
      (await byName.get('analyze_crm_opportunities')!.handler!({}, ctx)) as string,
    );
    expect(crmPipelineService.board).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'open' }),
    );
    expect(out.data.stalled.map((r: { id: number }) => r.id)).toEqual([3]);
    expect(out.data.at_risk.map((r: { id: number }) => r.id)).toEqual([5]);
    expect(out.data.likely_to_close.map((r: { id: number }) => r.id)).toEqual([4]);
    expect(out.data.stalled[0].suggested_action).toContain('create_crm_task');
    expect(out.data.stalled[0].normal_days_in_stage).toBe(4);
  });

  it('una oportunidad sola en su etapa sale estancada si supera min_days', async () => {
    const { byName, crmPipelineService } = setup();
    crmPipelineService.board.mockResolvedValue({
      pipeline: { id: 1, name: 'Ventas', is_default: true },
      truncated: false,
      stages: [{ id: 1, opportunities: [card(1, 1, 200)] }],
    });
    const out = JSON.parse(
      (await byName.get('analyze_crm_opportunities')!.handler!({}, ctx)) as string,
    );
    expect(out.data.stalled.map((r: { id: number }) => r.id)).toEqual([1]);
    expect(out.data.stalled[0].days_without_movement).toBe(200);
    expect(out.data.stalled[0].normal_days_in_stage).toBeNull();
  });

  it('una etapa igual de quieta sale completa como estancada', async () => {
    const { byName, crmPipelineService } = setup();
    crmPipelineService.board.mockResolvedValue({
      pipeline: { id: 1, name: 'Ventas', is_default: true },
      truncated: false,
      stages: [{ id: 1, opportunities: [card(1, 1, 90), card(2, 1, 90), card(3, 1, 90)] }],
    });
    const out = JSON.parse(
      (await byName.get('analyze_crm_opportunities')!.handler!({}, ctx)) as string,
    );
    expect(out.data.stalled.map((r: { id: number }) => r.id).sort()).toEqual([1, 2, 3]);
    expect(out.summary).toContain('3 estancada');
  });

  it('respeta min_days y pone primero la que más supera lo normal de su etapa', async () => {
    const { byName, crmPipelineService } = setup();
    crmPipelineService.board.mockResolvedValue({
      pipeline: { id: 1, name: 'Ventas', is_default: true },
      truncated: false,
      stages: [
        { id: 1, opportunities: [card(1, 1, 40), card(2, 1, 40), card(3, 1, 40), card(7, 1, 3)] },
        { id: 3, opportunities: [card(4, 3, 35), card(5, 3, 8), card(6, 3, 8)] },
      ],
    });
    const out = JSON.parse(
      (await byName.get('analyze_crm_opportunities')!.handler!({ min_days: 30 }, ctx)) as string,
    );
    expect(out.data.stalled.map((r: { id: number }) => r.id)).toEqual([4, 1, 2, 3]);
    expect(out.data.stalled[0].far_above_stage_normal).toBe(true);
    expect(out.data.stalled[1].far_above_stage_normal).toBeUndefined();
  });

  it('propaga la negativa del servicio sin lanzar', async () => {
    const { byName, crmPipelineService } = setup();
    crmPipelineService.board.mockRejectedValue(new Error('Sin acceso'));
    const out = JSON.parse(
      (await byName.get('analyze_crm_opportunities')!.handler!({}, ctx)) as string,
    );
    expect(out.error).toContain('Sin acceso');
  });
});
