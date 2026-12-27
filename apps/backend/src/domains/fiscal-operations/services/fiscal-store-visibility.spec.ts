import { NotFoundException } from '@nestjs/common';
import { ORGANIZATION_OWNED_LABEL } from '@common/helpers/store-visibility.helper';
import { FiscalOperationsContext } from './fiscal-context-resolver.service';
import { FiscalObligationService } from './fiscal-obligation.service';
import { TaxDeclarationDraftService } from './tax-declaration-draft.service';
import { FiscalCloseService } from './fiscal-close.service';
import { FiscalEvidenceService } from './fiscal-evidence.service';
import { FiscalAuditService } from './fiscal-audit.service';
import { FiscalFlowStateService } from './fiscal-flow-state.service';
import { mergeVisibility } from './fiscal-store-visibility.util';

/**
 * F1 · T1.3 (F1-R4, F1-R5, F1-R9, F1-R10): lecturas de tienda de Operación
 * fiscal con fiscal_scope ORGANIZATION.
 */
const base = {
  organization_id: 1,
  operating_scope: 'ORGANIZATION',
  accounting_entity_id: 77,
  accounting_entity: { id: 77 },
} as const;

// Petición de tienda (id 5) bajo ORGANIZATION: `store_id` queda null.
const storeUnderOrg = {
  ...base,
  store_id: null,
  fiscal_scope: 'ORGANIZATION',
  request_store_id: 5,
} as unknown as FiscalOperationsContext;
// Petición de organización (sin request_store_id).
const orgRequest = {
  ...base,
  store_id: null,
  fiscal_scope: 'ORGANIZATION',
} as unknown as FiscalOperationsContext;
// Tienda con fiscal_scope STORE.
const storeScope = {
  ...base,
  operating_scope: 'STORE',
  store_id: 5,
  fiscal_scope: 'STORE',
  request_store_id: 5,
} as unknown as FiscalOperationsContext;

const OWN_OR_ENTITY = { OR: [{ store_id: 5 }, { store_id: null }] };
const BASE_WHERE = { organization_id: 1, accounting_entity_id: 77 };

describe('mergeVisibility', () => {
  it('returns the same where when the fragment is empty', () => {
    const where = { a: 1 };
    expect(mergeVisibility(where, {})).toBe(where);
  });

  it('keeps an existing AND and OR', () => {
    const merged = mergeVisibility(
      { OR: [{ x: 1 }], AND: [{ y: 2 }] },
      { z: 3 },
    );
    expect(merged).toEqual({ OR: [{ x: 1 }], AND: [{ y: 2 }, { z: 3 }] });
  });
});

describe('FiscalObligationService store visibility', () => {
  const entityRow = {
    id: 1,
    store_id: null,
    type: 'vat',
    status: 'pending',
    due_date: new Date('2026-06-10'),
    estimated_amount: 900,
    final_amount: 800,
  };
  const storeRow = { ...entityRow, id: 2, store_id: 5 };

  const build = (rows: any[] = [entityRow, storeRow]) => {
    const prisma = {
      fiscal_obligations: {
        findMany: jest.fn().mockResolvedValue(rows),
        count: jest.fn().mockResolvedValue(rows.length),
        findFirst: jest.fn().mockResolvedValue(rows[0] ?? null),
        aggregate: jest.fn().mockResolvedValue({
          _sum: { estimated_amount: 10, final_amount: 20 },
        }),
      },
      tax_declaration_drafts: { count: jest.fn().mockResolvedValue(0) },
      fiscal_transmissions: { count: jest.fn().mockResolvedValue(0) },
      fiscal_close_sessions: { count: jest.fn().mockResolvedValue(0) },
    };
    const service = new FiscalObligationService(
      prisma as any,
      {} as any,
      { emit: jest.fn() } as any,
      {} as any,
      {} as any,
    );
    return { service, prisma };
  };

  it('store under ORGANIZATION: filters by own store and projects the entity row without amounts', async () => {
    const { service, prisma } = build();
    const result = await service.list([storeUnderOrg], {} as any);

    expect(prisma.fiscal_obligations.findMany.mock.calls[0][0].where).toEqual({
      ...BASE_WHERE,
      AND: [OWN_OR_ENTITY],
    });
    const [entity, own] = result.data as any[];
    expect(entity).not.toHaveProperty('estimated_amount');
    expect(entity).not.toHaveProperty('final_amount');
    expect(entity).toMatchObject({
      type: 'vat',
      status: 'pending',
      owner_scope: 'organization',
      owner_label: ORGANIZATION_OWNED_LABEL,
    });
    expect(entity.due_date).toEqual(entityRow.due_date);
    // Una obligación de la propia tienda no se rotula ni se recorta.
    expect(own).toEqual(storeRow);
  });

  it('by id of another store: not found, with the visibility filter in the where', async () => {
    const { service, prisma } = build([]);
    prisma.fiscal_obligations.findFirst.mockResolvedValue(null);
    await expect(service.findOne([storeUnderOrg], 99)).rejects.toThrow(
      NotFoundException,
    );
    expect(prisma.fiscal_obligations.findFirst.mock.calls[0][0].where).toEqual({
      ...BASE_WHERE,
      AND: [OWN_OR_ENTITY],
      id: 99,
    });
  });

  it('findOne projects the entity obligation', async () => {
    const { service } = build();
    const row: any = await service.findOne([storeUnderOrg], 1);
    expect(row).not.toHaveProperty('estimated_amount');
    expect(row.owner_label).toBe(ORGANIZATION_OWNED_LABEL);
  });

  it('overview does not sum entity amounts for a store under ORGANIZATION', async () => {
    const { service, prisma } = build();
    const result: any = await service.getOverview([storeUnderOrg]);
    expect(prisma.fiscal_obligations.aggregate).not.toHaveBeenCalled();
    expect(result.stats).not.toHaveProperty('estimated_amount');
    expect(result.stats).not.toHaveProperty('final_amount');
    expect(result.next_obligations[0]).not.toHaveProperty('estimated_amount');
    expect(
      prisma.fiscal_transmissions.count.mock.calls[0][0].where.AND,
    ).toEqual([{ store_id: 5 }]);
  });

  it.each([
    ['organization request', orgRequest],
    ['fiscal_scope STORE', storeScope],
  ])('%s: where and output identical to the base', async (_name, context) => {
    const { service, prisma } = build([entityRow]);
    const result: any = await service.list([context], {} as any);
    const where = prisma.fiscal_obligations.findMany.mock.calls[0][0].where;
    expect(where).toEqual({
      organization_id: 1,
      accounting_entity_id: 77,
    });
    expect(where).not.toHaveProperty('AND');
    expect(result.data[0]).toEqual(entityRow);

    const overview: any = await service.getOverview([context]);
    expect(prisma.fiscal_obligations.aggregate).toHaveBeenCalled();
    expect(overview.stats.estimated_amount).toBe(10);
    expect(overview.stats.final_amount).toBe(20);
  });
});

describe('TaxDeclarationDraftService store visibility', () => {
  const entityDraft = {
    id: 1,
    store_id: null,
    declaration_type: 'vat',
    status: 'draft',
    total_payable: 500,
    balance_due: 500,
    gross_base_amount: 1000,
    source_snapshot: { total: 1 },
    lines: [{ id: 1, base_amount: 1000 }],
    obligation: { id: 3, store_id: null, estimated_amount: 7, type: 'vat' },
  };

  const build = (draft: any = entityDraft) => {
    const prisma = {
      tax_declaration_drafts: {
        findMany: jest.fn().mockResolvedValue([draft]),
        count: jest.fn().mockResolvedValue(1),
        findFirst: jest.fn().mockResolvedValue(draft),
      },
      tax_declaration_lines: {
        findMany: jest.fn().mockResolvedValue([{ id: 1, base_amount: 1000 }]),
      },
    };
    const service = new TaxDeclarationDraftService(
      prisma as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    return { service, prisma };
  };

  it('store under ORGANIZATION: filters and projects the entity draft (list, findOne, nested obligation)', async () => {
    const { service, prisma } = build();
    const list: any = await service.list([storeUnderOrg], {} as any);
    expect(
      prisma.tax_declaration_drafts.findMany.mock.calls[0][0].where,
    ).toEqual({ ...BASE_WHERE, AND: [OWN_OR_ENTITY] });
    for (const row of [
      list.data[0],
      await service.findOne([storeUnderOrg], 1),
    ] as any[]) {
      expect(row).toMatchObject({
        declaration_type: 'vat',
        status: 'draft',
        owner_scope: 'organization',
        owner_label: ORGANIZATION_OWNED_LABEL,
      });
      for (const field of [
        'total_payable',
        'balance_due',
        'gross_base_amount',
        'source_snapshot',
        'lines',
      ]) {
        expect(row).not.toHaveProperty(field);
      }
      expect(row.obligation).not.toHaveProperty('estimated_amount');
    }
  });

  it('lines of an entity draft are empty for a store under ORGANIZATION', async () => {
    const { service, prisma } = build();
    await expect(service.getLines([storeUnderOrg], 1)).resolves.toEqual([]);
    expect(prisma.tax_declaration_lines.findMany).not.toHaveBeenCalled();
  });

  it('by id of another store: not found', async () => {
    const { service, prisma } = build();
    prisma.tax_declaration_drafts.findFirst.mockResolvedValue(null);
    await expect(service.findOne([storeUnderOrg], 9)).rejects.toThrow(
      NotFoundException,
    );
  });

  it.each([
    ['organization request', orgRequest],
    ['fiscal_scope STORE', storeScope],
  ])('%s: output identical to the base', async (_name, context) => {
    const { service, prisma } = build();
    const list: any = await service.list([context], {} as any);
    expect(
      prisma.tax_declaration_drafts.findMany.mock.calls[0][0].where,
    ).toEqual(BASE_WHERE);
    expect(list.data[0]).toEqual(entityDraft);
    await expect(service.getLines([context], 1)).resolves.toEqual([
      { id: 1, base_amount: 1000 },
    ]);
  });
});

describe('FiscalCloseService store visibility', () => {
  const entitySession = {
    id: 1,
    store_id: null,
    status: 'ready',
    period_year: 2026,
    summary: { total: 99 },
    checks: [
      {
        id: 1,
        title: 'x',
        status: 'passed',
        metadata: { n: 1 },
        result_summary: 'a: 10',
      },
    ],
  };
  const build = () => {
    const prisma = {
      fiscal_close_sessions: {
        findMany: jest.fn().mockResolvedValue([entitySession]),
        findFirst: jest.fn().mockResolvedValue(entitySession),
      },
    };
    const service = new FiscalCloseService(
      prisma as any,
      { emit: jest.fn() } as any,
      {} as any,
      // C1: the close now delegates month periods to the lifecycle; list and
      // findOne never touch it.
      {} as any,
    );
    return { service, prisma };
  };

  it('store under ORGANIZATION: filters and projects the entity session without summary', async () => {
    const { service, prisma } = build();
    const [listed]: any[] = await service.list([storeUnderOrg], {} as any);
    expect(
      prisma.fiscal_close_sessions.findMany.mock.calls[0][0].where,
    ).toEqual({
      ...BASE_WHERE,
      AND: [OWN_OR_ENTITY],
    });
    const one: any = await service.findOne([storeUnderOrg], 1);
    for (const row of [listed, one]) {
      expect(row).not.toHaveProperty('summary');
      expect(row.owner_label).toBe(ORGANIZATION_OWNED_LABEL);
      expect(row.status).toBe('ready');
      expect(row.checks[0]).not.toHaveProperty('metadata');
      expect(row.checks[0]).not.toHaveProperty('result_summary');
    }
  });

  it('by id of another store: not found', async () => {
    const { service, prisma } = build();
    prisma.fiscal_close_sessions.findFirst.mockResolvedValue(null);
    await expect(service.findOne([storeUnderOrg], 9)).rejects.toThrow(
      NotFoundException,
    );
  });

  it.each([
    ['organization request', orgRequest],
    ['fiscal_scope STORE', storeScope],
  ])('%s: output identical to the base', async (_name, context) => {
    const { service, prisma } = build();
    const [listed]: any[] = await service.list([context], {} as any);
    expect(
      prisma.fiscal_close_sessions.findMany.mock.calls[0][0].where,
    ).toEqual(BASE_WHERE);
    expect(listed).toEqual(entitySession);
  });
});

describe('FiscalEvidenceService store visibility', () => {
  const build = () => {
    const prisma = {
      fiscal_evidences: { findMany: jest.fn().mockResolvedValue([]) },
    };
    return {
      service: new FiscalEvidenceService(prisma as any, {} as any),
      prisma,
    };
  };

  it('store under ORGANIZATION: evidence of other stores is excluded; entity evidence needs a visible parent', async () => {
    const { service, prisma } = build();
    await service.list([storeUnderOrg], {} as any);
    const where = prisma.fiscal_evidences.findMany.mock.calls[0][0].where;
    expect(where.AND).toHaveLength(1);
    expect(where.AND[0].OR[0]).toEqual({ store_id: 5 });
    expect(where.AND[0].OR[1].store_id).toBeNull();
  });

  it.each([
    ['organization request', orgRequest],
    ['fiscal_scope STORE', storeScope],
  ])('%s: where identical to the base', async (_name, context) => {
    const { service, prisma } = build();
    await service.list([context], {} as any);
    expect(prisma.fiscal_evidences.findMany.mock.calls[0][0].where).toEqual(
      BASE_WHERE,
    );
  });
});

describe('FiscalAuditService store visibility', () => {
  const events = {
    findMany: jest.fn().mockResolvedValue([]),
    count: jest.fn().mockResolvedValue(0),
  };
  const service = new FiscalAuditService({
    fiscal_operation_events: events,
  } as any);
  beforeEach(() => jest.clearAllMocks());

  it('store under ORGANIZATION: adds the events fragment (own store or whitelisted entity resources)', async () => {
    await service.list([storeUnderOrg], {} as any, { store_id: 5 });
    const where = events.findMany.mock.calls[0][0].where;
    const fragment = where.AND.find(
      (part: any) =>
        Array.isArray(part.OR) &&
        part.OR[0]?.store_id === 5 &&
        part.OR[1]?.resource_type,
    );
    expect(fragment.OR[1].resource_type.in).toEqual(
      expect.arrayContaining(['fiscal_obligation', 'tax_declaration_draft']),
    );
    expect(events.count).toHaveBeenCalledWith({ where });
  });

  it('fiscal_scope STORE: where identical to the base (no extra fragment)', async () => {
    await service.list([storeScope], {} as any, { store_id: 5 });
    const where = events.findMany.mock.calls[0][0].where;
    expect(where.AND).toHaveLength(3);
  });
});

describe('P1-1 · NIT amounts never reach the store through history or evidence metadata', () => {
  const entityEvent = {
    id: 10,
    store_id: null,
    event_type: 'fiscal.declaration.generated',
    resource_type: 'tax_declaration_draft',
    metadata: {
      declaration_type: 'vat',
      period_year: 2026,
      period_month: 11,
      line_count: 4,
      total_payable: 500,
      totals: { total: 500 },
    },
  };
  const ownEvent = {
    id: 11,
    store_id: 5,
    event_type: 'fiscal.transmission.sent',
    resource_type: 'fiscal_transmission',
    metadata: { total_payable: 42 },
  };
  const buildAudit = () => {
    const events = {
      findMany: jest.fn().mockResolvedValue([entityEvent, ownEvent]),
      count: jest.fn().mockResolvedValue(2),
    };
    return new FiscalAuditService({ fiscal_operation_events: events } as any);
  };

  it('store under ORGANIZATION: NIT event keeps type and period, drops total_payable and any other key, and is labelled', async () => {
    const result: any = await buildAudit().list([storeUnderOrg], {} as any, {
      store_id: 5,
    });
    const nit = result.data.find((row: any) => row.id === 10);
    expect(nit.metadata).toEqual({
      declaration_type: 'vat',
      period_year: 2026,
      period_month: 11,
    });
    expect(JSON.stringify(nit)).not.toContain('500');
    expect(nit.owner_label).toBe(ORGANIZATION_OWNED_LABEL);
    // Lo de la propia tienda sale como hoy.
    expect(result.data.find((row: any) => row.id === 11)).toEqual(ownEvent);
  });

  it.each([
    ['organization request', orgRequest],
    ['fiscal_scope STORE', storeScope],
  ])('%s: events come out untouched (F1-R10)', async (_name, context) => {
    const result: any = await buildAudit().list([context], {} as any);
    expect(result.data).toEqual([entityEvent, ownEvent]);
  });

  const entityEvidence = {
    id: 20,
    store_id: null,
    metadata: {
      source_type: 'tax_declaration_draft',
      source_id: 1,
      amount: 500,
    },
  };

  it('store under ORGANIZATION: NIT evidence in the evidence list keeps only its source', async () => {
    const prisma = {
      fiscal_evidences: {
        findMany: jest.fn().mockResolvedValue([entityEvidence]),
      },
    };
    const service = new FiscalEvidenceService(prisma as any, {} as any);
    const [row]: any[] = await service.list([storeUnderOrg], {} as any);
    expect(row.metadata).toEqual({
      source_type: 'tax_declaration_draft',
      source_id: 1,
    });
    expect(row.owner_label).toBe(ORGANIZATION_OWNED_LABEL);
    const [orgRow]: any[] = await service.list([orgRequest], {} as any);
    expect(orgRow.metadata).toEqual(entityEvidence.metadata);
  });

  it('store under ORGANIZATION: evidence nested in a NIT declaration and obligation drops its amounts', async () => {
    const draft = {
      id: 1,
      store_id: null,
      total_payable: 500,
      evidence: entityEvidence,
      obligation: { id: 3, store_id: null, evidence: entityEvidence },
    };
    const prisma = {
      tax_declaration_drafts: { findFirst: jest.fn().mockResolvedValue(draft) },
    };
    const service = new TaxDeclarationDraftService(
      prisma as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const row: any = await service.findOne([storeUnderOrg], 1);
    expect(row.evidence.metadata).not.toHaveProperty('amount');
    expect(row.obligation.evidence.metadata).not.toHaveProperty('amount');
    expect(JSON.stringify(row)).not.toContain('500');
  });
});

describe('FiscalFlowStateService store visibility', () => {
  const build = () => {
    const prisma: any = {
      fiscal_transmissions: { groupBy: jest.fn().mockResolvedValue([]) },
      invoice_retry_queue: { count: jest.fn().mockResolvedValue(0) },
      withholding_calculations: { groupBy: jest.fn().mockResolvedValue([]) },
      payroll_runs: { groupBy: jest.fn().mockResolvedValue([]) },
      accounting_entries: { count: jest.fn().mockResolvedValue(0) },
      tax_declaration_drafts: { groupBy: jest.fn().mockResolvedValue([]) },
      fiscal_obligations: { groupBy: jest.fn().mockResolvedValue([]) },
    };
    const fiscalStatus = {
      getStatusBlock: jest.fn().mockResolvedValue({
        fiscal_status: {
          invoicing: { state: 'INACTIVE' },
          accounting: { state: 'INACTIVE' },
          payroll: { state: 'INACTIVE' },
        },
      }),
    };
    const service = new FiscalFlowStateService(
      prisma,
      fiscalStatus as any,
      { previewChecks: jest.fn() } as any,
    );
    return { service, prisma };
  };

  it('store under ORGANIZATION: per-model store filter on the tabla A reads', async () => {
    const { service, prisma } = build();
    await service.getFlowState([storeUnderOrg], {
      year: 2026,
      month: 5,
    } as any);
    expect(
      prisma.fiscal_transmissions.groupBy.mock.calls[0][0].where.AND,
    ).toEqual([{ store_id: 5 }]);
    expect(
      prisma.withholding_calculations.groupBy.mock.calls[0][0].where.AND,
    ).toEqual([{ store_id: 5 }]);
    expect(prisma.payroll_runs.groupBy.mock.calls[0][0].where.AND).toEqual([
      { store_id: 5 },
    ]);
    expect(prisma.accounting_entries.count.mock.calls[0][0].where.AND).toEqual([
      { store_id: 5 },
    ]);
    expect(
      prisma.fiscal_obligations.groupBy.mock.calls[0][0].where.AND,
    ).toEqual([OWN_OR_ENTITY]);
  });

  it.each([
    ['organization request', orgRequest],
    ['fiscal_scope STORE', storeScope],
  ])('%s: no AND added', async (_name, context) => {
    const { service, prisma } = build();
    await service.getFlowState([context], { year: 2026, month: 5 } as any);
    expect(
      prisma.fiscal_transmissions.groupBy.mock.calls[0][0].where,
    ).not.toHaveProperty('AND');
    expect(
      prisma.fiscal_obligations.groupBy.mock.calls[0][0].where,
    ).not.toHaveProperty('AND');
  });
});
