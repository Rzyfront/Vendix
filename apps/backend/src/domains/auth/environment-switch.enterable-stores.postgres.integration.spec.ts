import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../testing/destructive-e2e.guard';
import { EnvironmentSwitchService } from './environment-switch.service';

/**
 * Como gerente de una sola tienda, en Ajustes de la organización, quiero que
 * «Importar» me ofrezca solo las tiendas donde de verdad puedo entrar. Los
 * casos uno a uno están en environment-switch.enterable-stores.spec.ts; aquí,
 * la consulta contra roles y asignaciones guardados en la base.
 */
describeDestructiveE2E('Tiendas a las que puede entrar, contra roles reales (u5-25)', () => {
  jest.setTimeout(60_000);
  const prisma = new GlobalPrismaService();
  const db = prisma.withoutScope();
  const service = new EnvironmentSwitchService(
    prisma,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const tag = `ent-${process.pid}-${Date.now().toString(36)}`;
  let organizationId: number;
  let storeA: number;
  let storeB: number;
  let foreign: number;
  const roles = new Map<string, number>();

  const organization = async (name: string) =>
    (await db.organizations.create({ data: { name: `${name} ${tag}`, slug: `${name}-${tag}`, email: `${name}-${tag}@example.test` } })).id;
  const store = async (organization_id: number, name: string, is_active = true) =>
    (await db.stores.create({ data: { organization_id, name, slug: `${name.toLowerCase()}-${tag}`, is_active } })).id;

  /** Someone with those roles (`null`: in the whole organization), assigned to those stores. */
  async function entersWith(name: string, held: [role: string, store_id: number | null][], assigned: number[]) {
    const user = await db.users.create({
      data: {
        organization_id: organizationId, username: `${name}-${tag}`, email: `${name}-${tag}@example.test`,
        password: 'x', first_name: name, last_name: 'Prueba', state: 'active',
      },
    });
    for (const [role, store_id] of held) {
      await db.user_roles.create({ data: { user_id: user.id, role_id: roles.get(role), store_id } });
    }
    for (const store_id of assigned) await db.store_users.create({ data: { user_id: user.id, store_id } });
    return (await service.listEnterableStores(user.id)).map((s) => s.name);
  }

  beforeAll(async () => {
    assertDisposableDatabase();
    organizationId = await organization('propia');
    storeA = await store(organizationId, 'Centro');
    storeB = await store(organizationId, 'Norte');
    await store(organizationId, 'Cerrada', false);
    foreign = await store(await organization('ajena'), 'Ajena');
    const permission = await db.permissions.upsert({
      where: { name: 'store:imports:use' },
      update: {},
      create: { name: 'store:imports:use', path: `/api/store/imports/${tag}`, method: 'POST' },
    });
    for (const name of ['manager', 'owner', 'importador']) {
      const role = await db.roles.create({ data: { name, organization_id: organizationId } });
      roles.set(name, role.id);
    }
    await db.role_permissions.create({ data: { role_id: roles.get('importador')!, permission_id: permission.id } });
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  it('gerente solo de Centro, asignado a las dos y con el permiso de importar por otro rol de la organización: solo Centro', async () => {
    expect(await entersWith('uno', [['manager', storeA], ['importador', null]], [storeA, storeB])).toEqual(['Centro']);
  });

  it('gerente de toda la organización asignado a las dos: las dos; asignado a una: esa', async () => {
    expect(await entersWith('dos', [['manager', null]], [storeA, storeB])).toEqual(['Centro', 'Norte']);
    expect(await entersWith('tres', [['manager', null]], [storeB])).toEqual(['Norte']);
  });

  it('dueño: todas las activas de su organización, sin estar asignado, y ninguna de otra', async () => {
    expect(await entersWith('cuatro', [['owner', null]], [foreign])).toEqual(['Centro', 'Norte']);
  });

  it('gerente de una tienda de otra organización: ninguna', async () => {
    expect(await entersWith('cinco', [['manager', foreign]], [foreign])).toEqual([]);
  });
});
