import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { OrganizationFiscalController } from './organization-fiscal.controller';
import { StoreFiscalController } from './store-fiscal.controller';
import { FiscalAuditService } from './services/fiscal-audit.service';
import { FiscalOperationsContext } from './services/fiscal-context-resolver.service';

describe('Fiscal history store isolation', () => {
  const events = {
    findMany: jest.fn().mockResolvedValue([]),
    count: jest.fn().mockResolvedValue(0),
  };
  const audit = new FiscalAuditService({
    fiscal_operation_events: events,
  } as any);
  const fiscalContext = {
    organization_id: 10,
    store_id: null,
    accounting_entity_id: 77,
    fiscal_scope: 'ORGANIZATION',
    operating_scope: 'ORGANIZATION',
  } as FiscalOperationsContext;
  const contextResolver = {
    resolveForStore: jest.fn().mockResolvedValue(fiscalContext),
    resolveManyForOrganization: jest.fn().mockResolvedValue([fiscalContext]),
  };
  const response = {
    paginated: jest.fn((data, total, page, limit) => ({
      data,
      meta: { total, page, limit },
    })),
  };
  const controller = new StoreFiscalController(
    contextResolver as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    audit,
    {} as any,
    response as any,
  );
  const organizationController = new OrganizationFiscalController(
    contextResolver as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    audit,
    {} as any,
    response as any,
  );

  beforeEach(() => jest.clearAllMocks());

  it.each([
    { currentStore: 20, queryStore: 21 },
    { currentStore: 21, queryStore: 20 },
    { currentStore: 20, queryStore: undefined },
  ])(
    'limits store $currentStore to its own events despite store_id=$queryStore',
    async ({ currentStore, queryStore }) => {
      await RequestContextService.runIsolated(
        {
          user_id: 9,
          organization_id: 10,
          store_id: currentStore,
          is_super_admin: false,
          is_owner: true,
        },
        () =>
          controller.listHistory({
            event_type: 'pos_sale_without_fiscal_document',
            store_id: queryStore,
          }),
      );

      const where = {
        AND: [
          { organization_id: 10, accounting_entity_id: 77 },
          { event_type: 'pos_sale_without_fiscal_document' },
          { store_id: currentStore },
        ],
      };
      expect(events.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where }),
      );
      expect(events.count).toHaveBeenCalledWith({ where });
    },
  );

  it.each([
    {
      query: { event_type: 'fiscal_obligation_created' },
      eventFilter: { event_type: 'fiscal_obligation_created' },
    },
    {
      query: { event_type: 'fiscal_obligation_created', store_id: 21 },
      eventFilter: { event_type: 'fiscal_obligation_created' },
    },
    { query: { store_id: 21 }, eventFilter: {} },
    { query: {}, eventFilter: {} },
  ])(
    'includes organization-wide events but excludes sibling store events',
    async ({ query, eventFilter }) => {
      await RequestContextService.runIsolated(
        {
          user_id: 9,
          organization_id: 10,
          store_id: 20,
          is_super_admin: false,
          is_owner: true,
        },
        () => controller.listHistory(query),
      );

      const where = {
        AND: [
          { organization_id: 10, accounting_entity_id: 77 },
          eventFilter,
          { OR: [{ store_id: 20 }, { store_id: null }] },
        ],
      };
      expect(events.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where }),
      );
      expect(events.count).toHaveBeenCalledWith({ where });
    },
  );

  it('fails closed with a typed context error when the authenticated store is missing', async () => {
    await expect(
      RequestContextService.runIsolated(
        {
          user_id: 9,
          organization_id: 10,
          is_super_admin: false,
          is_owner: true,
        },
        () => controller.listHistory({}),
      ),
    ).rejects.toMatchObject({
      constructor: VendixHttpException,
      response: expect.objectContaining({
        error_code: ErrorCodes.STORE_CONTEXT_001.code,
      }),
    });
    expect(events.findMany).not.toHaveBeenCalled();
  });

  it('preserves organization history across stores in the consolidated entity', async () => {
    await organizationController.listHistory({
      event_type: 'pos_sale_without_fiscal_document',
    });

    const where = {
      AND: [
        { organization_id: 10, accounting_entity_id: 77 },
        { event_type: 'pos_sale_without_fiscal_document' },
      ],
    };
    expect(contextResolver.resolveManyForOrganization).toHaveBeenCalled();
    expect(events.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where }),
    );
    expect(events.count).toHaveBeenCalledWith({ where });
  });
});

/**
 * F1 · T1.3 (F1-R5 · R9): la posición fiscal del NIT no llega con montos a
 * una tienda bajo fiscal_scope ORGANIZATION; en STORE sale como hoy.
 */
describe('StoreFiscalController.getTaxPosition (F1 T1.3)', () => {
  function build(fiscal_scope: 'STORE' | 'ORGANIZATION') {
    const context = {
      organization_id: 10,
      store_id: fiscal_scope === 'STORE' ? 20 : null,
      request_store_id: 20,
      accounting_entity_id: 77,
      fiscal_scope,
      operating_scope: fiscal_scope,
    } as FiscalOperationsContext;
    const declarations = {
      preview: jest.fn().mockResolvedValue({ total_payable: 500 }),
    };
    const response = { success: jest.fn((data) => ({ data })) };
    const controller = new StoreFiscalController(
      { resolveForStore: jest.fn().mockResolvedValue(context) } as any,
      {} as any,
      {} as any,
      declarations as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      response as any,
    );
    return { controller, declarations };
  }

  it('ORGANIZATION: sin montos, rotulada «De la organización»', async () => {
    const { controller, declarations } = build('ORGANIZATION');
    const result: any = await controller.getTaxPosition({} as any);
    expect(declarations.preview).not.toHaveBeenCalled();
    expect(result.data).toMatchObject({
      owner_scope: 'organization',
      owner_label: 'De la organización',
      amounts_available: false,
    });
    expect(Object.keys(result.data).sort()).toEqual([
      'amounts_available',
      'message',
      'owner_label',
      'owner_scope',
    ]);
  });

  it('STORE: la misma salida que la base', async () => {
    const { controller, declarations } = build('STORE');
    const result: any = await controller.getTaxPosition({} as any);
    expect(declarations.preview).toHaveBeenCalled();
    expect(result.data).toEqual({ total_payable: 500 });
  });
});

/**
 * F1 · T1.3 (F1-R5 · R9, verificación A1): las respuestas de escritura de una
 * declaración o un cierre del NIT tampoco llevan montos a la tienda.
 */
describe('StoreFiscalController: escrituras sin montos del NIT (F1 T1.3)', () => {
  const context = {
    organization_id: 10,
    store_id: null,
    request_store_id: 20,
    accounting_entity_id: 77,
    fiscal_scope: 'ORGANIZATION',
    operating_scope: 'ORGANIZATION',
  } as FiscalOperationsContext;
  const declaration = {
    id: 1,
    store_id: null,
    status: 'draft',
    total_payable: 900,
    balance_due: 900,
    lines: [{ tax_amount: 1 }],
  };
  const session = { id: 2, store_id: null, status: 'open', summary: { total: 5 } };
  const response = {
    created: jest.fn((data) => ({ data })),
    updated: jest.fn((data) => ({ data })),
  };
  const controller = new StoreFiscalController(
    { resolveForStore: jest.fn().mockResolvedValue(context) } as any,
    {} as any,
    {} as any,
    {
      createDraft: jest.fn().mockResolvedValue(declaration),
      approveDraft: jest.fn().mockResolvedValue(declaration),
    } as any,
    { close: jest.fn().mockResolvedValue(session) } as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    response as any,
  );

  it('crear y aprobar el borrador devuelven la declaración sin montos ni líneas', async () => {
    for (const result of [
      await controller.createDraft({} as any),
      await controller.approveDeclaration(1),
    ] as any[]) {
      expect(result.data).toEqual({
        id: 1,
        store_id: null,
        status: 'draft',
        owner_scope: 'organization',
        owner_label: 'De la organización',
      });
    }
  });

  it('cerrar devuelve el cierre sin resumen', async () => {
    const result: any = await controller.close(2);
    expect(result.data.summary).toBeUndefined();
    expect(result.data.owner_label).toBe('De la organización');
  });
});
