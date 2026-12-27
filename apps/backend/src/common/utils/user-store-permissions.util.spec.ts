import { activePermissionNames, resolveStoreAccessContext } from './user-store-permissions.util';

const grant = (name: string, status = 'active') => ({ permissions: { name, status } });

function prisma(over: { user?: object | null; store?: object | null; roles?: object[] } = {}) {
  const {
    user = { email: 'a@b.co', state: 'active', locked_until: null, organization_id: 2 },
    store = { id: 5, organization_id: 2 },
    roles = [
      { roles: { name: 'admin', role_permissions: [grant('store:orders:read'), grant('store:x', 'inactive')] } },
      { roles: { name: 'cajero', role_permissions: [grant('store:orders:read')] } },
    ],
  } = over;
  return {
    users: { findUnique: jest.fn().mockResolvedValue(user) },
    stores: { findFirst: jest.fn().mockResolvedValue(store) },
    user_roles: { findMany: jest.fn().mockResolvedValue(roles) },
  };
}

describe('resolveStoreAccessContext', () => {
  it('arma el contexto de la persona en esa tienda, sin sesión ni súper administrador', async () => {
    const db = prisma();
    expect(await resolveStoreAccessContext(db as never, 9, 5)).toEqual({
      user_id: 9,
      organization_id: 2,
      store_id: 5,
      app_type: 'STORE_ADMIN',
      roles: ['admin', 'cajero'],
      permissions: ['store:orders:read'],
      is_super_admin: false,
      is_owner: false,
      email: 'a@b.co',
    });
    expect(db.user_roles.findMany.mock.calls[0][0].where).toEqual({
      user_id: 9,
      OR: [{ store_id: null }, { store_id: 5 }],
    });
  });

  it.each([
    ['usuario dado de baja', { user: { email: 'a', state: 'inactive', locked_until: null, organization_id: 2 } }],
    ['cuenta bloqueada', { user: { email: 'a', state: 'active', locked_until: new Date(Date.now() + 60_000), organization_id: 2 } }],
    ['otra organización', { store: { id: 5, organization_id: 3 } }],
    ['sin vínculo o tienda cerrada', { store: null }],
    ['sin roles', { roles: [] }],
    ['solo cliente', { roles: [{ roles: { name: 'customer', role_permissions: [] } }] }],
  ])('sin acceso: %s', async (_case, over) => {
    expect(await resolveStoreAccessContext(prisma(over) as never, 9, 5)).toBeNull();
  });
});

it('activePermissionNames descarta lo inactivo y acepta nombres', () => {
  expect(activePermissionNames([{ name: 'a', status: 'active' }, { name: 'b', status: 'inactive' }, 'c', null])).toEqual(['a', 'c']);
  expect(activePermissionNames(undefined)).toEqual([]);
});
