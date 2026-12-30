import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../testing/destructive-e2e.guard';
import { CashRegistersService } from './cash-registers.service';
import { SessionsService } from './sessions/sessions.service';

/**
 * QUI-1509 — como dueño, no quiero que una caja quede desactivada con un turno
 * abierto, aunque alguien lo abra en el mismo instante.
 */
describeDestructiveE2E('Desactivar una caja contra Postgres real (QUI-1509)', () => {
  jest.setTimeout(60_000);
  const prisma = new StorePrismaService();
  const db = prisma.withoutScope();
  const registers = new CashRegistersService(prisma);
  const sessions = new SessionsService(
    prisma,
    {} as never,
    { emit: jest.fn() } as never,
    {} as never,
    { getSettings: async () => ({}) } as never,
  );
  const run = Date.now();
  let sequence = 0;

  beforeAll(() => assertDisposableDatabase());
  afterAll(() => prisma.$disconnect());

  async function newRegister() {
    const tag = `desactivar-${run}-${++sequence}`;
    const organization = await db.organizations.create({
      data: { name: tag, slug: tag, email: `${tag}@example.com` },
    });
    const store = await db.stores.create({
      data: { name: tag, slug: tag, organization_id: organization.id },
    });
    const user = await db.users.create({
      data: {
        username: tag, email: `${tag}@example.com`, password: 'x', first_name: 'Ana', last_name: 'Demo',
        state: 'active', organization_id: organization.id,
      },
    });
    const register = await db.cash_registers.create({
      data: { store_id: store.id, name: 'Caja', code: 'C1', default_opening_amount: 50000 },
    });
    const as = <T>(work: () => Promise<T>) =>
      RequestContextService.run(
        { store_id: store.id, organization_id: organization.id, user_id: user.id } as never,
        work,
      );
    return {
      deactivate: () => as(() => registers.remove(register.id)),
      activate: () => as(() => registers.update(register.id, { is_active: true })),
      open: () => as(() => sessions.openSession({ cash_register_id: register.id, opening_amount: 0 })),
      row: () => db.cash_registers.findUniqueOrThrow({ where: { id: register.id } }),
      openCount: () =>
        db.cash_register_sessions.count({ where: { cash_register_id: register.id, status: 'open' } }),
    };
  }

  it('abrir turno y desactivar a la vez: solo gana uno', async () => {
    for (let round = 0; round < 10; round++) {
      const register = await newRegister();
      const results = await Promise.allSettled([register.open(), register.deactivate()]);
      expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
      expect((await register.row()).is_active).toBe((await register.openCount()) === 1);
    }
  });

  it('con turno abierto se rechaza; desactivar y activar deja la caja igual', async () => {
    const used = await newRegister();
    await used.open();
    await expect(used.deactivate()).rejects.toMatchObject({
      errorCode: 'CASH_REGISTER_OPEN_SESSION_001',
    });

    const free = await newRegister();
    const before = await free.row();
    await free.deactivate();
    await expect(free.open()).rejects.toThrow('no encontrada o inactiva');
    await free.activate();
    expect({ ...(await free.row()), updated_at: null }).toEqual({ ...before, updated_at: null });
    await free.open();
    expect(await free.openCount()).toBe(1);
  });
});
