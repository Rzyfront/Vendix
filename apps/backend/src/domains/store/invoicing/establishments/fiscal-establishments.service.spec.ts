import { RequestContextService } from '@common/context/request-context.service';
import type { EmissionEvaluation } from '@common/services/fiscal-process-readiness.service';
import {
  describeAxis,
  FiscalEstablishmentsService,
} from './fiscal-establishments.service';

/**
 * Como dueño de varias tiendas con el mismo NIT, quiero ver en un solo lugar si
 * cada tienda ya puede facturar y qué le falta. Nombres y números inventados.
 */
const FUTURE = new Date('2099-01-01T00:00:00Z');
const PAST = new Date('2020-01-01T00:00:00Z');
const KEY = 'a1'.repeat(20);
const CONFIG = {
  id: 1,
  configuration_type: 'invoicing',
  environment: 'production',
  enablement_status: 'enabled',
  certificate_s3_key: 'cert.p12',
  certificate_expiry: FUTURE,
};

const resolution = (over: Record<string, unknown> = {}) => ({
  id: 1,
  store_id: 11,
  document_type: 'sales_invoice',
  prefix: 'NTE',
  resolution_number: '18760000099',
  range_from: 1,
  range_to: 1000,
  current_number: 40,
  valid_from: PAST,
  valid_to: FUTURE,
  is_test_numbering: false,
  technical_key: KEY,
  created_at: PAST,
  ...over,
});

describe('FiscalEstablishmentsService', () => {
  const build = (opts: {
    scope?: 'STORE' | 'ORGANIZATION';
    owned?: any[];
    shared?: any[];
    expired?: any;
    legacy?: any[];
    names?: string[];
    blocked?: Partial<EmissionEvaluation>;
    configs?: any[];
  }) => {
    const byType = (rows: any[] | undefined, where: any) =>
      (rows ?? []).filter((r) => r.document_type === where.document_type);
    const client = {
      dian_configurations: { findMany: jest.fn().mockResolvedValue(opts.configs ?? [CONFIG]) },
      stores: {
        count: jest.fn().mockResolvedValue(2),
        findMany: jest.fn().mockResolvedValue([
          {
            id: 11,
            name: 'Tienda Norte',
            addresses: [
              {
                id: 2,
                type: 'shipping',
                address_line1: 'Casa de un comprador',
                municipality_code: '05001',
              },
              {
                id: 3,
                type: 'store_physical',
                address_line1: 'Calle 1 # 2-3',
                municipality_code: '85001',
              },
            ],
          },
        ]),
      },
      accounting_entities: {
        findUnique: jest.fn().mockResolvedValue({
          fiscal_scope: 'ORGANIZATION',
          store_id: null,
          organization_id: 9,
        }),
      },
      invoice_resolutions: {
        // Orden de `listStoreResolutionCandidates`: propias, compartidas, sin dueña.
        findMany: jest.fn(async ({ where }: any) => {
          if (where.AND) return byType(opts.shared, where);
          if (where.OR) return byType(opts.owned, where);
          return byType(opts.legacy, where);
        }),
        findFirst: jest.fn(async ({ where }: any) =>
          opts.expired && where.document_type === 'sales_invoice'
            ? opts.expired
            : null,
        ),
      },
      invoice_resolution_establishments: {
        findMany: jest
          .fn()
          .mockResolvedValue((opts.names ?? []).map((name) => ({ store: { name } }))),
      },
      invoices: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const evaluate = jest.fn().mockResolvedValue({
      ready: !opts.blocked,
      code: null,
      reason: null,
      pending: [],
      alert: false,
      ...opts.blocked,
    });
    const service = new FiscalEstablishmentsService(
      { withoutScope: () => client } as any,
      {
        requireFiscalScope: jest
          .fn()
          .mockResolvedValue(opts.scope ?? 'ORGANIZATION'),
        findFiscalAccountingEntityId: jest.fn().mockResolvedValue(77),
      } as any,
      { evaluate } as any,
      { reveal: (row: any) => row.technical_key } as any,
    );
    const run = <T>(fn: () => Promise<T>, store_id?: number) =>
      RequestContextService.run({ organization_id: 9, store_id } as any, fn);
    return { service, client, run, evaluate };
  };

  it('la tienda con numeración propia puede emitir y muestra el siguiente número', async () => {
    const { service, run } = build({ owned: [resolution()] });

    const result = await run(() => service.getForOrganization());

    const [store] = result.establishments;
    expect(store).toMatchObject({
      store_name: 'Tienda Norte',
      address: expect.stringContaining('Calle 1 # 2-3'),
      unrecognized_city: null,
    });
    expect(store.documents[0]).toMatchObject({
      state: 'ready',
      can_issue: true,
      numbering: { prefix: 'NTE', next_number: 41, range_to: 1000, shared_with: [] },
    });
    // Documento soporte: ni activado ni con numeración.
    expect(store.documents[1]).toMatchObject({
      state: 'missing',
      can_issue: false,
      numbering: null,
    });
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it('una numeración compartida desde antes sigue sirviendo y dice con quién', async () => {
    const { service, run } = build({
      shared: [resolution({ store_id: null })],
      names: ['Tienda Sur'],
    });
    const result = await run(() => service.getForOrganization());
    expect(result.establishments[0].documents[0]).toMatchObject({
      can_issue: true,
      numbering: { shared_with: ['Tienda Sur'] },
    });
  });

  it('vencida, agotada o de pruebas: no puede emitir y dice por qué', async () => {
    const state = async (opts: Parameters<typeof build>[0]) => {
      const { service, run } = build(opts);
      const { establishments } = await run(() => service.getForOrganization());
      return establishments[0].documents[0];
    };
    await expect(
      state({ expired: resolution({ valid_to: PAST }) }),
    ).resolves.toMatchObject({ state: 'expired', can_issue: false });
    await expect(
      state({ owned: [resolution({ current_number: 1000 })] }),
    ).resolves.toMatchObject({ state: 'exhausted', can_issue: false });
    await expect(
      state({ owned: [resolution({ is_test_numbering: true })] }),
    ).resolves.toMatchObject({ state: 'test', can_issue: false });
  });

  const invoiceOf = async (opts: Parameters<typeof build>[0]) => {
    const { service, run, evaluate } = build(opts);
    const { establishments } = await run(() => service.getForOrganization());
    return { document: establishments[0].documents[0], evaluate };
  };

  it.each([
    ['PLAN_MODULE_NOT_INCLUDED', 'Tu plan Básico no tiene facturación electrónica.'],
    ['INVOICING_AREA_001', 'Falta activar la facturación electrónica.'],
    ['INVOICING_PENDING_001', 'Falta la responsabilidad fiscal.'],
  ])('si la emisión se rechazaría por %s no dice que puede y muestra el motivo', async (code, reason) => {
    const { document, evaluate } = await invoiceOf({
      owned: [resolution()],
      blocked: { ready: false, code, reason },
    });
    expect(document).toMatchObject({
      state: 'ready',
      can_issue: false,
      blocked_reason: reason,
    });
    // La compuerta de ESA tienda; soporte no está activado y no se pregunta.
    expect(evaluate.mock.calls).toEqual([
      ['invoicing', 'invoice', { organization_id: 9, store_id: 11 }],
    ]);
  });

  it('una falla interna de la compuerta no enseña su texto', async () => {
    const { document } = await invoiceOf({
      owned: [resolution()],
      blocked: { ready: false, code: null, reason: 'connection refused' },
    });
    expect(document.can_issue).toBe(false);
    expect(document.blocked_reason).toContain('No pudimos comprobar');
  });

  it('documento soporte habilitado pregunta por su propio documento', async () => {
    const { evaluate } = await invoiceOf({
      configs: [CONFIG, { ...CONFIG, id: 2, configuration_type: 'support_document' }],
    });
    expect(evaluate.mock.calls.map((call) => call[1])).toEqual([
      'invoice',
      'support_document',
    ]);
  });

  it('la numeración SETP de la DIAN sin marcar es de pruebas', async () => {
    const { document } = await invoiceOf({
      owned: [
        resolution({
          prefix: 'SETP',
          resolution_number: '18760000001',
          range_from: 990000000,
          range_to: 995000000,
        }),
      ],
    });
    expect(document).toMatchObject({ state: 'test', can_issue: false });
  });

  it('salta la de clave técnica inservible, como el generador', async () => {
    const broken = resolution({ id: 5, technical_key: 'secreta' });
    await expect(invoiceOf({ owned: [broken] })).resolves.toMatchObject({
      document: { state: 'invalid_key', can_issue: false, fix_resolution_id: 5 },
    });
    await expect(
      invoiceOf({ owned: [broken, resolution({ id: 6, prefix: 'OK', range_from: 2 })] }),
    ).resolves.toMatchObject({
      document: { state: 'ready', can_issue: true, numbering: { prefix: 'OK' } },
    });
  });

  it('una numeración sin tienda se ofrece para asignarla, salvo la de pruebas', async () => {
    await expect(
      invoiceOf({ legacy: [resolution({ id: 8, store_id: null })] }),
    ).resolves.toMatchObject({
      document: { state: 'unassigned', fix_resolution_id: 8, numbering: null },
    });
    await expect(
      invoiceOf({ legacy: [resolution({ id: 8, store_id: null, prefix: 'SETP' })] }),
    ).resolves.toMatchObject({
      document: { state: 'missing', fix_resolution_id: null },
    });
  });

  it('con un NIT por tienda no cambia nada: ni panel ni aviso', async () => {
    const { service, client, run } = build({ scope: 'STORE' });
    await expect(run(() => service.getForOrganization())).resolves.toEqual({
      fiscal_scope: 'STORE',
      documents: [],
      establishments: [],
    });
    await expect(run(() => service.getForStore(), 11)).resolves.toEqual({
      managed_by_organization: false,
      documents: [],
      establishment: null,
    });
    expect(client.stores.findMany).not.toHaveBeenCalled();
  });

  it('la tienda solo consulta la suya', async () => {
    const { service, client, run } = build({ owned: [resolution()] });
    const result = await run(() => service.getForStore(), 11);
    expect(result.managed_by_organization).toBe(true);
    expect(client.stores.findMany.mock.calls[0][0].where).toEqual({
      organization_id: 9,
      id: 11,
    });
  });

  it('dice el estado y el paso que sigue de cada documento', () => {
    const now = new Date('2026-12-27T00:00:00Z');
    const at = (over: Partial<typeof CONFIG> | null) => {
      const { status, next_step } = describeAxis(
        'invoicing',
        over && { ...CONFIG, ...over },
        now,
      );
      return [status, next_step];
    };
    expect(at(null)).toEqual(['not_configured', 'start']);
    expect(
      at({ environment: 'test', enablement_status: 'not_started', certificate_s3_key: null as any }),
    ).toEqual(['not_configured', 'upload_certificate']);
    expect(at({ environment: 'test', enablement_status: 'not_started' })).toEqual([
      'not_configured',
      'run_tests',
    ]);
    expect(at({ environment: 'test', enablement_status: 'testing' })).toEqual([
      'testing',
      'finish_tests',
    ]);
    expect(at({ environment: 'test' })).toEqual(['testing', 'go_live']);
    expect(at({})).toEqual(['enabled', null]);
    expect(at({ certificate_expiry: PAST })).toEqual([
      'attention',
      'renew_certificate',
    ]);
  });
});
