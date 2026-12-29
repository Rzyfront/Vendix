import { RequestContextService } from '@common/context/request-context.service';
import { AuditService } from '@common/audit/audit.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../../../testing/destructive-e2e.guard';
import { CustomersService } from '../../customers.service';
import { CrmSegmentQueryService } from './crm-segment-query.service';
import { CrmSegmentsService } from './crm-segments.service';

const CROWD = 5000;

/**
 * QUI-1481 — Como dueño de una tienda, quiero buscar un cliente dentro de un
 * segmento, para confirmar rápido si quedó incluido.
 */
describeDestructiveE2E('Buscar un cliente dentro de un segmento (QUI-1481)', () => {
  jest.setTimeout(60_000);
  const prisma = new StorePrismaService();
  const db = prisma.withoutScope();
  const query = new CrmSegmentQueryService(prisma, {} as CustomersService);
  const service = new CrmSegmentsService(prisma, query, {
    log: jest.fn(),
  } as unknown as AuditService);
  const run = Date.now();
  let organizationId: number;
  let roleId: number;
  let sequence = 0;
  let store: number;
  let other: number;
  let automatic: number;
  let manual: number;
  const ids: Record<string, number> = {};

  const newStore = async () => {
    const tag = `seg-${run}-${++sequence}`;
    return (
      await db.stores.create({
        data: { name: tag, slug: tag, organization_id: organizationId, timezone: 'America/Bogota' },
      })
    ).id;
  };

  const newCustomer = async (
    store_id: number,
    data: {
      first_name?: string;
      last_name?: string;
      legal_name?: string;
      person_type?: 'NATURAL' | 'JURIDICA';
      document_number?: string;
      verification_digit?: string;
      phone?: string;
      email?: string;
    },
    source = 'pos',
  ) => {
    const tag = `cli-${run}-${++sequence}`;
    const user = await db.users.create({
      data: {
        first_name: '',
        last_name: '',
        email: `${tag}@example.com`,
        ...data,
        username: tag,
        password: 'x',
        organization_id: organizationId,
        user_roles: { create: { role_id: roleId } },
      },
    });
    await db.store_users.create({
      data: { store_id, user_id: user.id, crm_source: source, createdAt: new Date('2020-01-01') },
    });
    return user.id;
  };

  const newSegment = async (store_id: number, name: string, is_dynamic: boolean) =>
    (
      await db.crm_segments.create({
        data: {
          store_id,
          name,
          is_dynamic,
          filter: {
            op: 'and',
            rules: is_dynamic ? [{ field: 'source', cmp: 'eq', value: 'pos' }] : [],
          },
        },
      })
    ).id;

  const addByHand = (segment_id: number, ...customers: number[]) =>
    db.crm_segment_members.createMany({
      data: customers.map((customer_id) => ({ store_id: store, segment_id, customer_id })),
    });

  const search = (segment: number, text?: string, limit = 25) =>
    RequestContextService.runIsolated(
      {
        store_id: store,
        organization_id: organizationId,
        is_super_admin: false,
        is_owner: true,
      } as never,
      () => service.customers(segment, { search: text, limit }),
    );
  const found = async (segment: number, text: string) =>
    (await search(segment, text)).data.map((row) => row.id);

  beforeAll(async () => {
    assertDisposableDatabase();
    // The CI schema comes from schema.prisma, without the functions of the
    // migrations: same body as 20260917113922_pos_search_extensions.
    await db.$executeRawUnsafe('CREATE EXTENSION IF NOT EXISTS unaccent');
    await db.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION public.immutable_unaccent(text) RETURNS text
      LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT AS $func$
        SELECT replace(replace(unaccent('unaccent'::regdictionary,
          replace(replace($1, 'ñ', chr(57344)), 'Ñ', chr(57345))), chr(57344), 'ñ'), chr(57345), 'Ñ')
      $func$`);

    const tag = `seg-${run}`;
    organizationId = (
      await db.organizations.create({ data: { name: tag, slug: tag, email: `${tag}@example.com` } })
    ).id;
    const role = await db.roles.findFirst({ where: { name: 'customer' } });
    roleId = (role ?? (await db.roles.create({ data: { name: 'customer' } }))).id;
    store = await newStore();
    other = await newStore();

    // The oldest of the segment: they are on its last page.
    ids.maria = await newCustomer(store, {
      first_name: 'María José',
      last_name: 'Núñez',
      document_number: '1.020.304.050',
      phone: '3001234567',
      email: `maria.${run}@correo.co`,
    });
    ids.company = await newCustomer(store, {
      legal_name: 'Óptica Panorama S.A.S.',
      person_type: 'JURIDICA',
      document_number: '900765432',
      verification_digit: '1',
      phone: '+57 310 999 8877',
    });
    ids.passport = await newCustomer(store, { first_name: 'John', last_name: 'Smith', document_number: 'AB-778899' });
    ids.hand = await newCustomer(store, { first_name: 'Pedro', last_name: 'Aparte' }, 'web');
    ids.outside = await newCustomer(store, { first_name: 'Lucía', last_name: 'Afuera' }, 'web');
    ids.foreign = await newCustomer(other, { first_name: 'Ramiro', last_name: 'Ajeno' });

    // A segment of thousands, created after them.
    await db.$executeRaw`
      WITH people AS (
        INSERT INTO "users" ("username", "email", "password", "first_name", "last_name", "organization_id", "updated_at")
        SELECT ${`masa-${run}-`}::text || n, ${`masa-${run}-`}::text || n || '@example.com', 'x', 'Relleno', 'Masa', ${organizationId}::int, NOW()
        FROM generate_series(1, ${CROWD}::int) n
        RETURNING "id"
      ), roles AS (
        INSERT INTO "user_roles" ("user_id", "role_id") SELECT "id", ${roleId}::int FROM people
      )
      INSERT INTO "store_users" ("store_id", "user_id", "crm_source")
      SELECT ${store}::int, "id", 'pos' FROM people`;

    automatic = await newSegment(store, 'Automático', true);
    manual = await newSegment(store, 'Manual', false);
    await addByHand(automatic, ids.hand, ids.company);
    await addByHand(manual, ids.maria, ids.company);
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  it('encuentra a un cliente de la última página y no cambia el total del segmento', async () => {
    const total = CROWD + 4;
    const all = await search(automatic);
    expect(all.meta).toMatchObject({ total, segment_total: total });
    expect(all.data.map((row) => row.id)).not.toContain(ids.maria);

    const result = await search(automatic, 'maria jose');
    expect(result.data.map((row) => row.id)).toEqual([ids.maria]);
    expect(result.meta).toMatchObject({ total: 1, segment_total: total, totalPages: 1 });
    expect(result.outside).toBeUndefined();
  });

  it.each([
    ['mayúsculas y tildes', 'MARIA JOSÉ'],
    ['palabras en otro orden', 'núñez maría'],
    ['espacios de más', '  maría    josé  '],
    ['sin espacios', 'mariajose'],
    ['documento sin puntos', '1020304050'],
    ['documento con espacios', '1 020 304 050'],
    ['teléfono', '3001234567'],
    ['teléfono con espacios', '300 123 4567'],
    ['teléfono con indicativo', '+57 300 123 4567'],
    ['indicativo sin «+»', '573001234567'],
    ['indicativo a medio escribir', '+57 300 12'],
    ['nombre y teléfono', 'maria 3001234567'],
    ['correo', `MARIA.${run}@correo.co`],
  ])('ignora la forma de escribir: %s', async (_case, text) => {
    expect(await found(automatic, text)).toEqual([ids.maria]);
    expect(await found(manual, text)).toEqual([ids.maria]);
  });

  it.each([
    ['razón social', 'optica panorama'],
    ['NIT', '900.765.432'],
    ['NIT con dígito de verificación', '900765432-1'],
    ['teléfono guardado con indicativo', '3109998877'],
  ])('encuentra a una empresa por %s', async (_case, text) => {
    expect(await found(automatic, text)).toEqual([ids.company]);
  });

  it('encuentra un documento con letras', async () => {
    expect(await found(automatic, 'ab 778899')).toEqual([ids.passport]);
  });

  it('dice si cada cliente entró por condición, a mano o por las dos', async () => {
    const via = async (segment: number, text: string) => (await search(segment, text)).data[0].via;
    expect(await via(automatic, 'maria')).toBe('rule');
    expect(await via(automatic, 'pedro')).toBe('manual');
    expect(await via(automatic, 'panorama')).toBe('both');
    expect(await via(manual, 'panorama')).toBe('manual');
  });

  it('si está en la tienda pero no en el segmento, lo dice; de otra tienda, nunca', async () => {
    const outside = await search(manual, 'lucia');
    expect(outside.data).toEqual([]);
    expect(outside.meta).toMatchObject({ total: 0, segment_total: 2 });
    expect(outside.outside?.total).toBe(1);
    expect(outside.outside?.customers.map((row) => row.id)).toEqual([ids.outside]);

    expect((await search(automatic, 'ramiro')).outside).toEqual({ total: 0, customers: [] });
  });

  it('los comodines y las comillas son texto', async () => {
    for (const text of ['%', '_', '\\', "' OR '1'='1", '100%']) {
      expect(await found(automatic, text)).toEqual([]);
    }
  });
});
