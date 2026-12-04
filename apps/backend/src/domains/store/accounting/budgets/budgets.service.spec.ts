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
});
