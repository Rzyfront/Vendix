import { NON_STAFF_ROLES, staffRecipientExcluder } from './outbound-email-staff';

describe('staffRecipientExcluder (QUI-1198 r3 H1 H4 H10)', () => {
  const db = () => ({ users: { count: jest.fn().mockResolvedValue(0) } });

  it('matches the lower-cased address among the organization users with a staff role, in any state', async () => {
    const d = db();
    d.users.count.mockResolvedValue(1);
    await expect(staffRecipientExcluder(d, { organization_id: 4 })(' Asesor@Tienda.CO ')).resolves.toBe(true);
    expect(d.users.count).toHaveBeenCalledWith({
      where: {
        organization_id: 4,
        email: 'asesor@tienda.co',
        user_roles: { some: { roles: { name: { notIn: NON_STAFF_ROLES } } } },
      },
    });
  });

  it('a signer of a store is looked up through the organization that owns the store', async () => {
    const d = db();
    await expect(staffRecipientExcluder(d, { store_id: 10 })('cliente@b.co')).resolves.toBe(false);
    expect(d.users.count).toHaveBeenCalledWith({
      where: expect.objectContaining({
        organizations: { stores: { some: { id: 10 } } },
        email: 'cliente@b.co',
      }),
    });
  });

  it('customers and the platform are not staff', () => {
    expect(NON_STAFF_ROLES).toEqual(['customer', 'super_admin']);
  });

  it('a failed lookup rejects: the recorder then records nothing for that copy', async () => {
    const d = db();
    d.users.count.mockRejectedValue(new Error('db down'));
    await expect(staffRecipientExcluder(d, { organization_id: 4 })('x@y.co')).rejects.toThrow('db down');
  });
});
