import {
  INTERNAL_ADDRESSES_MAX,
  NON_STAFF_ROLES,
  isInternalAddress,
  loadStoreInternalAddresses,
  staffRecipientExcluder,
} from './outbound-email-staff';

describe('staffRecipientExcluder (QUI-1198 r3 H1 H4 H10)', () => {
  const db = () => ({
    users: { count: jest.fn().mockResolvedValue(0) },
    organizations: { count: jest.fn().mockResolvedValue(0) },
  });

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

  it('r7 H7: the organization mailbox (info@, no user behind it) is internal, matched without case', async () => {
    const d = db();
    d.organizations.count.mockResolvedValue(1);
    await expect(staffRecipientExcluder(d, { store_id: 10 })(' Info@Tienda.CO ')).resolves.toBe(true);
    expect(d.organizations.count).toHaveBeenCalledWith({
      where: {
        stores: { some: { id: 10 } },
        email: { equals: 'info@tienda.co', mode: 'insensitive' },
      },
    });
    await staffRecipientExcluder(d, { organization_id: 4 })('info@tienda.co');
    expect(d.organizations.count).toHaveBeenLastCalledWith({
      where: { id: 4, email: { equals: 'info@tienda.co', mode: 'insensitive' } },
    });
  });

  it('r7 H7: a Vendix reception mailbox is internal without any lookup', async () => {
    const d = db();
    for (const mailbox of ['bandeja', 'flujos', 'facturas']) {
      await expect(
        staffRecipientExcluder(d, { store_id: 10 })(
          `${mailbox}-0123456789abcdef0123456789abcdef@recepcion.vendix.online`,
        ),
      ).resolves.toBe(true);
    }
    expect(d.users.count).not.toHaveBeenCalled();
    expect(d.organizations.count).not.toHaveBeenCalled();
  });

  it('a staff member short-circuits: the organization mailbox is not looked up', async () => {
    const d = db();
    d.users.count.mockResolvedValue(1);
    await expect(staffRecipientExcluder(d, { store_id: 10 })('asesor@tienda.co')).resolves.toBe(true);
    expect(d.organizations.count).not.toHaveBeenCalled();
  });
});

describe('loadStoreInternalAddresses / isInternalAddress (QUI-1198 r7 H1)', () => {
  const db = (staff: Array<{ email: string | null }>, organization: { email: string | null } | null) => ({
    users: { findMany: jest.fn().mockResolvedValue(staff) },
    organizations: { findFirst: jest.fn().mockResolvedValue(organization) },
  });

  it('lists the lower-cased staff and organization addresses; a reception mailbox is internal too', async () => {
    const internal = await loadStoreInternalAddresses(
      db([{ email: 'Asesor@Tienda.co' }, { email: null }], { email: 'INFO@tienda.co' }) as never,
      7,
    );
    expect([...(internal ?? [])].sort()).toEqual(['asesor@tienda.co', 'info@tienda.co']);
    expect(isInternalAddress(' ASESOR@tienda.co', internal!)).toBe(true);
    expect(isInternalAddress('bandeja-0123456789abcdef0123456789abcdef@x.co', internal!)).toBe(true);
    expect(isInternalAddress('cliente@x.co', internal!)).toBe(false);
  });

  it('more staff than the limit answers null (the caller keeps the Reply-To)', async () => {
    const staff = Array.from({ length: INTERNAL_ADDRESSES_MAX + 1 }, (_v, i) => ({ email: `p${i}@x.co` }));
    await expect(loadStoreInternalAddresses(db(staff, null) as never, 7)).resolves.toBeNull();
  });
});
