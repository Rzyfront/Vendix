import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException } from '../../../../common/errors';
import { BudgetsService } from './budgets.service';

/** F1 · T1.4 (F1-R6, F1-R9, F1-R10) — presupuestos de la organización vistos desde la tienda. */
describe('BudgetsService — presupuestos de la organización', () => {
  const own = { id: 1, store_id: 2, status: 'draft', budget_lines: [] };
  const org = { id: 2, store_id: null, status: 'draft', budget_lines: [] };

  const build = (rows: any[]) => {
    const prisma: any = {
      budgets: {
        findMany: jest.fn().mockResolvedValue(rows),
        count: jest.fn().mockResolvedValue(rows.length),
        findFirst: jest.fn(({ where }: any) =>
          Promise.resolve(rows.find((r) => r.id === where.id) ?? null),
        ),
        update: jest.fn().mockResolvedValue({}),
        delete: jest.fn().mockResolvedValue({}),
        create: jest.fn().mockResolvedValue({ id: 9 }),
      },
      budget_lines: { upsert: jest.fn(), createMany: jest.fn() },
      fiscal_periods: { findFirst: jest.fn().mockResolvedValue({ id: 1 }) },
      $transaction: jest.fn(),
    };
    return { prisma, service: new BudgetsService(prisma) };
  };
  const asStore = <T>(fn: () => Promise<T>) =>
    RequestContextService.run(
      {
        organization_id: 1,
        store_id: 2,
        user_id: 9,
        app_type: 'STORE_ADMIN',
      } as any,
      fn,
    );
  const asOrg = <T>(fn: () => Promise<T>) =>
    RequestContextService.run(
      {
        organization_id: 1,
        store_id: 2,
        user_id: 9,
        app_type: 'ORG_ADMIN',
      } as any,
      fn,
    );

  it('la lista rotula solo lo de la organización; lo de la tienda queda idéntico', async () => {
    const { service } = build([own, org]);
    const { data } = await asStore(() => service.findAll({} as any));
    expect(data[0]).toEqual(own);
    expect(data[1]).toMatchObject({
      id: 2,
      owner_scope: 'organization',
      owner_label: 'De la organización',
    });
  });

  it('en una petición de organización no rotula nada', async () => {
    const { service } = build([own, org]);
    const { data } = await asOrg(() => service.findAll({} as any));
    expect(data).toEqual([own, org]);
  });

  it('el detalle de lo de la organización viene rotulado', async () => {
    const { service } = build([own, org]);
    await expect(asStore(() => service.findOne(2))).resolves.toMatchObject({
      owner_label: 'De la organización',
    });
  });

  it.each([
    ['update', (s: BudgetsService) => s.update(2, { name: 'x' } as any)],
    [
      'updateLines',
      (s: BudgetsService) => s.updateLines(2, { lines: [] } as any),
    ],
    ['approve', (s: BudgetsService) => s.approve(2)],
    ['activate', (s: BudgetsService) => s.activate(2)],
    ['close', (s: BudgetsService) => s.close(2)],
    ['remove', (s: BudgetsService) => s.remove(2)],
  ])(
    '%s sobre un presupuesto de la organización → 403 sin escribir',
    async (_n, run) => {
      const { service, prisma } = build([own, org]);
      const err: any = await asStore(() => run(service)).catch((e) => e);
      expect(err).toBeInstanceOf(VendixHttpException);
      expect(err.getStatus()).toBe(403);
      expect(JSON.stringify(err.getResponse())).toContain(
        'es de la organización',
      );
      expect(prisma.budgets.update).not.toHaveBeenCalled();
      expect(prisma.budgets.delete).not.toHaveBeenCalled();
      expect(prisma.budget_lines.upsert).not.toHaveBeenCalled();
    },
  );

  it('desde la organización sí se edita lo de la organización', async () => {
    const { service, prisma } = build([own, org]);
    await asOrg(() => service.update(2, { name: 'x' } as any));
    expect(prisma.budgets.update).toHaveBeenCalled();
  });

  it('duplicar uno de la organización crea el borrador en la tienda', async () => {
    const { service, prisma } = build([own, org]);
    prisma.budgets.findFirst.mockImplementation(({ where }: any) =>
      Promise.resolve(
        [own, org, { id: 9, store_id: 2 }].find((r) => r.id === where.id) ??
          null,
      ),
    );
    await asStore(() => service.duplicate(2, 1));
    expect(prisma.budgets.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ store_id: 2 }),
      }),
    );
  });

  /** F1 r2 P1-N1: crear desde la tienda y luego operar lo creado. */
  describe('creado desde la tienda (dos tiendas: 2 y la hermana 3)', () => {
    const sister = { id: 3, store_id: 3, status: 'draft', budget_lines: [] };
    // StorePrismaService deja ver a la tienda 2 solo lo suyo y lo de la organización.
    const buildScoped = (extra: any[] = []) => {
      const rows: any[] = [org, sister, ...extra];
      const built = build(rows);
      built.prisma.budgets.findFirst.mockImplementation(({ where }: any) =>
        Promise.resolve(
          rows.find(
            (r) =>
              r.id === where.id && (r.store_id === null || r.store_id === 2),
          ) ?? null,
        ),
      );
      built.prisma.budgets.create.mockImplementation(({ data }: any) => {
        const row = { id: 10, status: 'draft', budget_lines: [], ...data };
        rows.push(row);
        return Promise.resolve(row);
      });
      return built;
    };

    it('crear sin store_id guarda la tienda del contexto, no la del cliente', async () => {
      const { service, prisma } = buildScoped();
      await asStore(() =>
        service.create({ fiscal_period_id: 1, name: 'P' } as any),
      );
      await asStore(() =>
        service.create({ fiscal_period_id: 1, name: 'Q', store_id: 3 } as any),
      );
      expect(prisma.budgets.create.mock.calls[0][0].data.store_id).toBe(2);
      expect(prisma.budgets.create.mock.calls[1][0].data.store_id).toBe(2);
    });

    it('desde la organización se respeta el store_id del DTO o queda de la organización', async () => {
      const { service, prisma } = buildScoped();
      await asOrg(() =>
        service.create({ fiscal_period_id: 1, name: 'P', store_id: 3 } as any),
      );
      await asOrg(() =>
        service.create({ fiscal_period_id: 1, name: 'Q' } as any),
      );
      expect(prisma.budgets.create.mock.calls[0][0].data.store_id).toBe(3);
      expect(prisma.budgets.create.mock.calls[1][0].data.store_id).toBeNull();
    });

    it.each([
      ['update', (s: BudgetsService) => s.update(10, { name: 'x' } as any)],
      ['approve', (s: BudgetsService) => s.approve(10)],
      ['remove', (s: BudgetsService) => s.remove(10)],
    ])('%s sobre lo recién creado por la tienda → escribe', async (_n, run) => {
      const { service, prisma } = buildScoped();
      await asStore(() =>
        service.create({ fiscal_period_id: 1, name: 'P' } as any),
      );
      await asStore(() => run(service));
      const writes =
        prisma.budgets.update.mock.calls.length +
        prisma.budgets.delete.mock.calls.length;
      expect(writes).toBe(1);
    });

    it('lo recién creado no viene rotulado como de la organización', async () => {
      const { service } = buildScoped();
      await asStore(() =>
        service.create({ fiscal_period_id: 1, name: 'P' } as any),
      );
      const row: any = await asStore(() => service.findOne(10));
      expect(row.owner_scope).toBeUndefined();
    });

    it('la tienda sigue sin poder editar lo de la organización (403)', async () => {
      const { service, prisma } = buildScoped();
      const err: any = await asStore(() =>
        service.update(2, { name: 'x' } as any),
      ).catch((e) => e);
      expect(err.getStatus()).toBe(403);
      expect(prisma.budgets.update).not.toHaveBeenCalled();
    });

    it('la tienda no alcanza lo de la tienda hermana (404, sin escribir)', async () => {
      const { service, prisma } = buildScoped();
      const err: any = await asStore(() =>
        service.update(3, { name: 'x' } as any),
      ).catch((e) => e);
      expect(err).toBeInstanceOf(VendixHttpException);
      expect(err.getStatus()).toBe(404);
      expect(prisma.budgets.update).not.toHaveBeenCalled();
    });

    /**
     * F1-Q3 = A (DT-89): la migración 20270126100000 asigna a la tienda lo que
     * el historial permite atribuir; lo demás queda `store_id null`, de solo
     * lectura desde la tienda y operable desde la organización.
     */
    describe('registros viejos (F1-Q3 = A)', () => {
      const actions: Array<[string, string, (s: BudgetsService, id: number) => Promise<unknown>]> = [
        ['update', 'draft', (s, id) => s.update(id, { name: 'x' } as any)],
        ['updateLines', 'draft', (s, id) => s.updateLines(id, { lines: [] } as any)],
        ['approve', 'draft', (s, id) => s.approve(id)],
        ['activate', 'approved', (s, id) => s.activate(id)],
        ['close', 'active', (s, id) => s.close(id)],
        ['remove', 'draft', (s, id) => s.remove(id)],
      ];
      const writesOf = (prisma: any) =>
        prisma.budgets.update.mock.calls.length +
        prisma.budgets.delete.mock.calls.length +
        prisma.$transaction.mock.calls.length;
      const row = (id: number, store_id: number | null, status: string) => ({
        id,
        store_id,
        status,
        fiscal_period_id: 1,
        budget_lines: [],
      });

      it.each(actions)(
        'con evidencia (asignado a la tienda): la tienda hace %s',
        async (_n, status, run) => {
          const { service, prisma } = buildScoped([row(20, 2, status)]);
          await asStore(() => run(service, 20));
          expect(writesOf(prisma)).toBe(1);
        },
      );

      it.each(actions)(
        'sin evidencia: %s desde la tienda → 403 claro, sin escribir',
        async (_n, status, run) => {
          const { service, prisma } = buildScoped([row(21, null, status)]);
          const err: any = await asStore(() => run(service, 21)).catch((e) => e);
          expect(err).toBeInstanceOf(VendixHttpException);
          expect(err.getStatus()).toBe(403);
          expect(JSON.stringify(err.getResponse())).toContain(
            'Este presupuesto es de la organización. Solo se puede consultar desde la tienda.',
          );
          expect(writesOf(prisma)).toBe(0);
        },
      );

      it.each(actions)(
        'sin evidencia: la organización hace %s',
        async (_n, status, run) => {
          const { service, prisma } = buildScoped([row(21, null, status)]);
          await asOrg(() => run(service, 21));
          expect(writesOf(prisma)).toBe(1);
        },
      );
    });
  });
});
