import { Test, TestingModule } from '@nestjs/testing';
import { StorePrismaService } from '../services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';

describe('StorePrismaService', () => {
  let service: StorePrismaService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [StorePrismaService],
    }).compile();

    service = module.get<StorePrismaService>(StorePrismaService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('should have scoped models available', () => {
    expect(service.products).toBeDefined();
    expect(service.categories).toBeDefined();
    expect(service.orders).toBeDefined();
    expect(service.payments).toBeDefined();
    expect(service.stock_levels).toBeDefined();
  });

  it('should have withoutScope method', () => {
    expect(service.withoutScope).toBeDefined();
  });

  it('should have transaction method', () => {
    expect(service.$transaction).toBeDefined();
  });

  // A model listed in `relational_scopes` is only actually filtered if it is
  // ALSO registered in `all_scoped_models`. dian_configurations had the former
  // without the latter, so every `where: { id }` lookup in the DIAN domain was
  // cross-tenant readable. Guard the registration explicitly.
  it('registers dian_configurations in the query-scoping extensions', () => {
    const extensions = (service as any).createStoreQueryExtensions();

    expect(extensions.dian_configurations).toBeDefined();
    expect(typeof extensions.dian_configurations.findFirst).toBe('function');
    expect(typeof extensions.dian_configurations.update).toBe('function');
  });

  // Mismo fallo que dian_configurations: `booking_reschedule_requests` tenía
  // getter hacia scoped_client pero no estaba en all_scoped_models, así que
  // `cancelRescheduleRequest` podía actualizar la solicitud de otra tienda.
  it('registers booking_reschedule_requests in the query-scoping extensions', () => {
    const extensions = (service as any).createStoreQueryExtensions();

    expect(extensions.booking_reschedule_requests).toBeDefined();
    expect(typeof extensions.booking_reschedule_requests.findUnique).toBe(
      'function',
    );
    expect(typeof extensions.booking_reschedule_requests.update).toBe(
      'function',
    );
  });

  describe('mergeScopedWhere', () => {
    it('keeps a unique store_id at the top level when applying the same scope', () => {
      const result = (service as any).mergeScopedWhere(
        { store_id: 11 },
        { store_id: 11 },
      );

      expect(result).toEqual({ store_id: 11 });
    });

    it('keeps unique fields at the top level and adds non-conflicting scope filters', () => {
      const result = (service as any).mergeScopedWhere(
        { id: 123 },
        { store_id: 11 },
      );

      expect(result).toEqual({ id: 123, store_id: 11 });
    });

    it('keeps the unique id while applying the dian_configurations OR-scope', () => {
      const result = (service as any).mergeScopedWhere(
        { id: 22 },
        { organization_id: 2, OR: [{ store_id: 5 }, { store_id: null }] },
      );

      expect(result).toEqual({
        id: 22,
        organization_id: 2,
        OR: [{ store_id: 5 }, { store_id: null }],
      });
    });

    it('preserves impossible conflicting scope checks without losing the unique key', () => {
      const result = (service as any).mergeScopedWhere(
        { store_id: 99 },
        { store_id: 11 },
      );

      expect(result).toEqual({ store_id: 99, AND: [{ store_id: 11 }] });
    });
  });

  /**
   * FQ1 · TQ1.4 (K-07): bajo fiscal_scope STORE, la tienda solo ve sus
   * cuentas por pagar y las de la organización (store_id null), nunca las de
   * otra tienda. F1 · T1.4 extiende la regla a ORGANIZATION.
   */
  describe('accounts_payable por tienda (FQ1 TQ1.4)', () => {
    const STORE_FILTER = { OR: [{ store_id: 70 }, { store_id: null }] };

    async function scopedWhere(
      model: string,
      operation: string,
      args: any,
      fiscal_scope: 'STORE' | 'ORGANIZATION' | null,
    ) {
      (service as any).baseClient = {
        organizations: {
          findUnique: jest
            .fn()
            .mockResolvedValue(fiscal_scope ? { fiscal_scope } : null),
        },
      };
      jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ organization_id: 1, store_id: 70 } as any);
      const query = jest.fn().mockResolvedValue(null);
      await (service as any).applyStoreScoping(model, operation, args, query);
      return query.mock.calls[0][0].where;
    }

    afterEach(() => jest.restoreAllMocks());

    it('STORE: la lista filtra por la tienda o la organización', async () => {
      await expect(
        scopedWhere(
          'accounts_payable',
          'findMany',
          { where: { status: 'open' } },
          'STORE',
        ),
      ).resolves.toEqual({
        status: 'open',
        organization_id: 1,
        ...STORE_FILTER,
      });
    });

    it('STORE: buscar una cuenta para pagarla también filtra por tienda', async () => {
      await expect(
        scopedWhere(
          'accounts_payable',
          'findFirst',
          { where: { id: 9 } },
          'STORE',
        ),
      ).resolves.toEqual({ id: 9, organization_id: 1, ...STORE_FILTER });
    });

    it('STORE: una búsqueda con su propio OR conserva ambos filtros', async () => {
      const search = { OR: [{ document_number: 'X' }, { notes: 'X' }] };
      await expect(
        scopedWhere(
          'accounts_payable',
          'findMany',
          { where: { ...search } },
          'STORE',
        ),
      ).resolves.toEqual({
        ...search,
        organization_id: 1,
        AND: [STORE_FILTER],
      });
    });

    it.each(['ap_payments', 'ap_payment_schedules'])(
      'STORE: %s filtra por la tienda de su cuenta por pagar',
      async (model) => {
        await expect(
          scopedWhere(model, 'findMany', { where: {} }, 'STORE'),
        ).resolves.toEqual({
          accounts_payable: { organization_id: 1, ...STORE_FILTER },
        });
      },
    );

    // F1 · T1.4 (R10 · DT-80): bajo ORGANIZATION también se quita lo de otra
    // tienda; lo de la organización (store_id null) sigue visible y pagable.
    it('ORGANIZATION: filtra por la tienda o la organización (F1 T1.4)', async () => {
      await expect(
        scopedWhere(
          'accounts_payable',
          'findMany',
          { where: {} },
          'ORGANIZATION',
        ),
      ).resolves.toEqual({ organization_id: 1, ...STORE_FILTER });
    });

    it.each([
      ['budgets', 'STORE'],
      ['budgets', 'ORGANIZATION'],
      ['fixed_assets', 'STORE'],
      ['fixed_assets', 'ORGANIZATION'],
      ['payroll_novelties', 'STORE'],
      ['payroll_novelties', 'ORGANIZATION'],
    ] as const)(
      '%s bajo %s: lo de la tienda y lo de la organización (F1 T1.4)',
      async (model, scope) => {
        await expect(
          scopedWhere(model, 'findMany', { where: {} }, scope),
        ).resolves.toEqual({ organization_id: 1, ...STORE_FILTER });
      },
    );

    // QUI-1142: antes `late_withholdings` solo filtraba por organización (el
    // helper no tenía caso y devolvía `{}`): la tienda A veía y resolvía las
    // retenciones tardías de la tienda B.
    it.each(['STORE', 'ORGANIZATION'] as const)(
      'late_withholdings bajo %s: solo las de la tienda, ni de otra tienda ni sin tienda (QUI-1142)',
      async (scope) => {
        await expect(
          scopedWhere(
            'late_withholdings',
            'findMany',
            { where: { status: { in: ['pending', 'deferred'] } } },
            scope,
          ),
        ).resolves.toEqual({
          status: { in: ['pending', 'deferred'] },
          organization_id: 1,
          store_id: 70,
        });
      },
    );

    it('una retención tardía de otra tienda pedida por id para resolverla queda fuera (QUI-1142)', async () => {
      await expect(
        scopedWhere(
          'late_withholdings',
          'findFirst',
          { where: { id: 5 } },
          'STORE',
        ),
      ).resolves.toEqual({ id: 5, organization_id: 1, store_id: 70 });
    });

    it('un presupuesto de otra tienda pedido por id queda fuera (F1 T1.4)', async () => {
      await expect(
        scopedWhere(
          'budgets',
          'findFirst',
          { where: { id: 5 } },
          'ORGANIZATION',
        ),
      ).resolves.toEqual({ id: 5, organization_id: 1, ...STORE_FILTER });
    });

    it('otros modelos de organización no consultan el fiscal_scope', async () => {
      const where = await scopedWhere(
        'suppliers',
        'findMany',
        { where: {} },
        'STORE',
      );
      expect(where).toEqual({ organization_id: 1 });
      expect(
        (service as any).baseClient.organizations.findUnique,
      ).not.toHaveBeenCalled();
    });

    describe('fiscal_scope memorizado por petición (P2-2)', () => {
      function setup() {
        const findUnique = jest
          .fn()
          .mockResolvedValue({ fiscal_scope: 'STORE' });
        (service as any).baseClient = { organizations: { findUnique } };
        const query = jest.fn().mockResolvedValue(null);
        const scope = (model: string) =>
          (service as any).applyStoreScoping(
            model,
            'findMany',
            { where: {} },
            query,
          );
        return { findUnique, query, scope };
      }
      const ctx = () => ({ organization_id: 1, store_id: 70 }) as any;

      it('dentro de una petición consulta organizations una sola vez', async () => {
        const { findUnique, query, scope } = setup();
        await RequestContextService.run(ctx(), () =>
          Promise.all([
            scope('accounts_payable'),
            scope('accounts_payable'),
            scope('ap_payments'),
            scope('ap_payment_schedules'),
          ]),
        );
        expect(findUnique).toHaveBeenCalledTimes(1);
        expect(query.mock.calls[0][0].where).toEqual({
          organization_id: 1,
          ...STORE_FILTER,
        });
      });

      it('cada petición consulta de nuevo (no se comparte entre peticiones)', async () => {
        const { findUnique, query, scope } = setup();
        await RequestContextService.run(ctx(), () => scope('accounts_payable'));
        findUnique.mockResolvedValue({ fiscal_scope: 'ORGANIZATION' });
        await RequestContextService.run(ctx(), () => scope('accounts_payable'));
        expect(findUnique).toHaveBeenCalledTimes(2);
        expect(query.mock.calls[1][0].where).toEqual({
          organization_id: 1,
          ...STORE_FILTER,
        });
      });

      it('sin AsyncLocalStorage no memoriza', async () => {
        const { findUnique, scope } = setup();
        jest.spyOn(RequestContextService, 'getContext').mockReturnValue(ctx());
        await scope('accounts_payable');
        await scope('accounts_payable');
        expect(findUnique).toHaveBeenCalledTimes(2);
      });

      it('un fallo de la consulta no queda memorizado', async () => {
        const { findUnique, scope } = setup();
        findUnique.mockRejectedValueOnce(new Error('db down'));
        await RequestContextService.run(ctx(), async () => {
          await expect(scope('accounts_payable')).rejects.toThrow('db down');
          await scope('accounts_payable');
        });
        expect(findUnique).toHaveBeenCalledTimes(2);
      });
    });

    it('la relación compartida del scope no se muta entre llamadas', async () => {
      const first = await scopedWhere(
        'ap_payments',
        'findMany',
        { where: {} },
        'STORE',
      );
      const snapshot = JSON.parse(JSON.stringify(first));
      await scopedWhere(
        'ap_payments',
        'findMany',
        { where: {} },
        'ORGANIZATION',
      );
      expect(first).toEqual(snapshot);
      expect(first).toEqual({
        accounts_payable: { organization_id: 1, ...STORE_FILTER },
      });
    });
  });
});
