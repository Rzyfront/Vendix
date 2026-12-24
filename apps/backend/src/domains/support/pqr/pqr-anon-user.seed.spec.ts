import { readFileSync } from 'fs';
import { join } from 'path';
import { seedPqrAnonUser } from '../../../../prisma/seeds/pqr-anon-user.seed';

jest.mock('../../../../prisma/seeds/shared/client', () => ({
  getPrismaClient: jest.fn(),
}));

/** In-memory client: only what the seed reads and writes. */
function fakeClient(platformOrg: { id: number } | null) {
  const users: Array<Record<string, unknown> & { id: number }> = [];
  return {
    rows: users,
    organizations: { findFirst: jest.fn(async () => platformOrg) },
    users: {
      findFirst: jest.fn(
        async ({ where }: { where: { email: string } }) =>
          users.find((u) => u.email === where.email) ?? null,
      ),
      findUnique: jest.fn(
        async ({ where }: { where: { id: number } }) =>
          users.find((u) => u.id === where.id) ?? null,
      ),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: users.length + 1, ...data };
        users.push(row);
        return row;
      }),
    },
  };
}

describe('seedPqrAnonUser (QUI-1202)', () => {
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('creates the user PqrService looks up, in the platform organization', async () => {
    const client = fakeClient({ id: 7 });

    const result = await seedPqrAnonUser(client as never);

    expect(result).toEqual({ userId: 1, organizationId: 7, created: true });
    expect(client.rows[0]).toMatchObject({
      email: 'anon-pqr@vendix.online',
      organization_id: 7,
      password: '!disabled!',
    });
  });

  it('running on every deploy reuses the same user', async () => {
    const client = fakeClient({ id: 7 });

    await seedPqrAnonUser(client as never);
    const second = await seedPqrAnonUser(client as never);

    expect(second).toEqual({ userId: 1, organizationId: 7, created: false });
    expect(client.rows).toHaveLength(1);
  });

  it('does not fail the deploy when the platform organization is missing', async () => {
    const client = fakeClient(null);

    await expect(seedPqrAnonUser(client as never)).resolves.toMatchObject({
      created: false,
    });
    expect(client.rows).toHaveLength(0);
  });

  it('is registered in the production seed runner', () => {
    const runner = readFileSync(
      join(__dirname, '../../../../prisma/seed-production.ts'),
      'utf8',
    );
    expect(runner).toMatch(/fn: seedPqrAnonUser\b/);
  });
});
