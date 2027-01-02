import { ForbiddenException } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import type { BulkImportEntityHandler } from '../../../bulk-import/bulk-import.types';
import { BULK_ENTITY_PROFILES } from '../../../bulk-import/services/bulk-column-mapper.service';
import {
  importCanRevert,
  type ImportStagingRow,
} from '../../contracts/imports-contract';
import { CustomersImportTargetAdapter, withCustomerPerson } from './customers-import-target.adapter';
import { CustomersExistingWriter } from './customers-existing.writer';

/**
 * T0.4 · f0-08 (odd/tasks/importador-universal.md, S4 · S7 · §4.2, §9.2).
 *
 * Como dueño de una tienda que importa su base de clientes en el Importador,
 * quiero que la revisión muestre lo mismo que hará la carga: un cliente que ya
 * existe en la tienda (por documento, NIT sin su DV) solo recibe la
 * dirección de la fila, un correo ya usado en la organización se rechaza, un
 * NIT con el DV equivocado se marca antes de cargar, y al deshacer un cliente
 * creado solo se archiva si nadie lo usó, para no duplicar clientes ni romper
 * ventas ya hechas.
 *
 * Pasos en pantalla: Importador → subir «clientes.xlsx» → Revisar: la fila
 * con «900.123.456-8» y dirección aparece como «Actualizar»; sin dirección,
 * «Este cliente ya existe…»; la fila con «900.123.456-1» muestra «El dígito de
 * verificación…». Historial → Deshacer: un cliente con ventas queda «Ya se usó
 * en ventas; no se archiva».
 *
 * El deshacer se prueba con filas en `party-import-targets.postgres.spec.ts`.
 */

function setup() {
  const inner = {
    entity: 'customers',
    defaultUploadType: 'customers',
    defaultApplyEndpoint: 'store/bulk-import/customers/apply',
    requiredPermission: 'store:customers:create',
    dryRun: jest.fn(),
    applyPage: jest.fn(),
  } as unknown as BulkImportEntityHandler;

  const users = {
    findMany: jest.fn().mockResolvedValue([]),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    count: jest.fn().mockResolvedValue(0),
    findUnique: jest.fn(),
  };
  const staging = {
    findMany: jest.fn().mockResolvedValue([]),
    updateMany: jest.fn(),
    count: jest.fn(),
  };
  const prisma: Record<string, unknown> = {
    users,
    import_staging_rows: staging,
    withoutScope: () => ({ $queryRaw: jest.fn().mockResolvedValue([]) }),
  };
  const adapter = new CustomersImportTargetAdapter(
    inner,
    prisma as unknown as StorePrismaService,
  );
  return { adapter, users, staging };
}

const ctx = {
  user_id: 5,
  organization_id: 11,
  store_id: 22,
  is_super_admin: false,
  is_owner: true,
  permissions: ['store:imports:revert', 'store:customers:update'],
};
const inStore = <T>(fn: () => Promise<T>): Promise<T> =>
  RequestContextService.runIsolated(ctx, fn);

const row = (
  id: number,
  data: Record<string, unknown>,
): ImportStagingRow => ({
  id,
  table_id: '1',
  row_ref: `Hoja1!${id}`,
  row_number: id,
  data,
  action: 'create',
  status: 'valid',
  existing_id: null,
  issues: [],
});

describe('CustomersImportTargetAdapter — contract', () => {
  it('exposes the customers target over the legacy writer', () => {
    const { adapter } = setup();
    expect(adapter.key).toBe('customers');
    expect(adapter.requiredPermission).toBe('store:customers:create');
    expect(adapter.movements).toEqual(['create', 'upsert']);
    expect(adapter.matchKeys).toEqual([
      ['document_type', 'document_number'],
      ['email'],
    ]);
    const email = adapter.fields.find((f) => f.key === 'email');
    expect(email?.synonyms).toEqual(
      BULK_ENTITY_PROFILES.customers.synonyms.email,
    );
  });
});

describe('CustomersImportTargetAdapter — permissions (§5.5)', () => {
  it('declares the load and undo columns of §5.5', () => {
    const { adapter } = setup();
    expect(adapter.movementPermissions).toEqual({
      create: ['store:customers:create'],
      upsert: ['store:customers:create', 'store:customers:update'],
    });
    expect(adapter.revertPermission).toEqual(['store:customers:update']);
    expect(
      importCanRevert('customers', ['store:imports:revert', 'store:customers:create'], {
        is_author: true,
      }),
    ).toBe(false);
  });

  it('store:customers:create without store:customers:update cannot undo, and nothing is read', async () => {
    const { adapter, users } = setup();
    const createOnly = {
      ...ctx,
      permissions: ['store:imports:revert', 'store:customers:create'],
    };
    await expect(
      RequestContextService.runIsolated(createOnly, () =>
        adapter.revertItems([], [], { tx: {} as never, revert_public_id: 'r', now: new Date() }),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      RequestContextService.runIsolated({ ...ctx, permissions: undefined }, () =>
        adapter.revertItems([], [], { tx: {} as never, revert_public_id: 'r', now: new Date() }),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(users.findMany).not.toHaveBeenCalled();
    expect(users.updateMany).not.toHaveBeenCalled();
  });
});

describe('CustomersImportTargetAdapter — validateRows', () => {
  it('matches a NIT written with dots and DV against the stored number, inside the store', async () => {
    const { adapter, users } = setup();
    users.findMany.mockResolvedValue([
      { id: 70, document_type: 'NIT', document_number: '900123456' },
    ]);

    const [v] = await inStore(() =>
      adapter.validateRows(
        [
          row(1, {
            document_number: '900.123.456-8',
            person_type: 'JURIDICA',
            legal_name: 'Acme SAS',
            address_line_1: 'Cra 7 # 10-20',
            city: 'Bogotá',
          }),
        ],
        { table_id: '1', movement: 'upsert' },
      ),
    );

    expect(v).toMatchObject({
      row_id: 1,
      action: 'update',
      existing_id: 70,
      status: 'valid',
    });
    const where = users.findMany.mock.calls[0][0].where;
    expect(where.AND[1]).toEqual({ organization_id: 11 });
    // The enum column gets an exact match; the number keeps the insensitive one.
    const keyFilter = JSON.stringify(where.AND[0]);
    expect(keyFilter).toContain('"document_type":"NIT"');
    expect(keyFilter).toContain('"equals":"900123456"');
    expect(keyFilter).toContain('"state":{"not":"archived"}');
    expect(keyFilter).toContain('"name":"customer"');
    // QUI-1265: solo clientes de esta tienda.
    expect(keyFilter).toContain('"store_users":{"some":{"store_id":22}}');
    // Only the document resolves an existing customer.
    expect(keyFilter).not.toContain('"email"');
  });

  it('rejects an existing customer row without address, like the writer', async () => {
    const { adapter, users } = setup();
    users.findMany.mockResolvedValue([
      { id: 70, document_type: 'CC', document_number: '1020' },
    ]);

    const [v] = await inStore(() =>
      adapter.validateRows(
        [row(1, { first_name: 'Ana', document_number: '1020' })],
        { table_id: '1', movement: 'upsert' },
      ),
    );

    expect(v).toMatchObject({ action: 'error', status: 'error', existing_id: 70 });
    expect(v.issues).toContainEqual(
      expect.objectContaining({
        code: 'customer_exists',
        message:
          'Este cliente ya existe; la importación solo puede agregarle una dirección. Agrega la dirección o quita la fila.',
      }),
    );
  });

  it('una persona con razón social y otro nombre avisa cuál se pierde; una empresa o el mismo nombre no', async () => {
    const { adapter, users } = setup();
    users.findMany.mockResolvedValue([]);
    const rows = [
      row(1, { full_name: 'C001', legal_name: 'Ana Ruiz', document_type: 'CC', document_number: '52123456' }),
      row(2, { full_name: 'Ana Ruiz', legal_name: 'ANA RUIZ', document_type: 'CC', document_number: '52123457' }),
      row(3, { full_name: 'Tienda', legal_name: 'Acme SAS', person_type: 'JURIDICA', document_number: '900123456-8' }),
    ];
    const found = await inStore(() => adapter.validateRows(rows, { table_id: '1', movement: 'create' }));
    const warned = found.map((v) => v.issues.find((i) => i.code === 'legal_name_not_used'));
    expect(warned[0]).toMatchObject({ severity: 'warning', message: expect.stringContaining('se guardará como «C001» y la razón social «Ana Ruiz» no se guarda') });
    expect(warned.slice(1)).toEqual([undefined, undefined]);
  });

  it('rejects a new customer whose email belongs to any user of the organization', async () => {
    const { adapter, users } = setup();
    users.findMany.mockImplementation((args: { where: unknown }) =>
      Promise.resolve(
        JSON.stringify(args.where).includes('"email":{"in"')
          ? [{ email: 'Ana@Acme.co' }]
          : [],
      ),
    );

    const [v] = await inStore(() =>
      adapter.validateRows(
        [row(1, { first_name: 'Ana', email: 'ana@acme.co ' })],
        { table_id: '1', movement: 'create' },
      ),
    );

    expect(v).toMatchObject({ action: 'error', status: 'error' });
    expect(v.issues).toContainEqual(
      expect.objectContaining({
        code: 'email_in_use',
        message: 'El correo «ana@acme.co» ya está registrado en la organización.',
      }),
    );
    const emailCall = users.findMany.mock.calls.find((c) =>
      JSON.stringify(c[0].where).includes('"email":{"in"'),
    );
    // Organization only: an employee with the same email also blocks it.
    expect(emailCall?.[0].where).toEqual({
      AND: [
        {
          email: { in: ['ana@acme.co'], mode: 'insensitive' },
          state: { not: 'archived' },
        },
        { organization_id: 11 },
      ],
    });
  });

  it('QUI-1265: same email and document in another store is an update when the row has an address', async () => {
    const run = async (document_number: string, user_roles = [{ id: 1 }]) => {
      const { adapter, users } = setup();
      users.findMany.mockImplementation((args: { where: unknown }) =>
        Promise.resolve(
          JSON.stringify(args.where).includes('"email":{"in"')
            ? [{ id: 70, email: 'ana@acme.co', document_type: 'CC', document_number: '1020', user_roles }]
            : [],
        ),
      );
      const [v] = await inStore(() =>
        adapter.validateRows(
          [row(1, { first_name: 'Ana', email: 'ana@acme.co', document_number, address_line_1: 'Cra 1', city: 'Cali' })],
          { table_id: '1', movement: 'upsert' },
        ),
      );
      return v;
    };
    expect(await run('1020')).toMatchObject({ action: 'update', existing_id: 70, status: 'valid' });
    expect((await run('9999')).issues).toContainEqual(
      expect.objectContaining({ code: 'email_in_use' }),
    );
    // Staff user (no customer role): the writer rejects it, so does the preview.
    expect((await run('1020', [])).issues).toContainEqual(
      expect.objectContaining({ code: 'email_in_use' }),
    );
  });

  it('flags a NIT whose DV does not match the DIAN modulo 11', async () => {
    const { adapter } = setup();
    const [v] = await inStore(() =>
      adapter.validateRows(
        [row(1, { document_type: 'NIT', document_number: '900123456-1', legal_name: 'Acme SAS' })],
        { table_id: '1', movement: 'create' },
      ),
    );
    expect(v.status).toBe('error');
    expect(v.issues).toContainEqual(
      expect.objectContaining({ code: 'nit_dv_mismatch', suggestion: '8' }),
    );
  });

  it('requires the legal name of a NIT, a name or document, and the city of an address', async () => {
    const { adapter } = setup();
    const out = await inStore(() =>
      adapter.validateRows(
        [
          row(1, { document_type: 'NIT', document_number: '900123456' }),
          row(2, { phone: '3001234567' }),
          row(3, { first_name: 'Ana', address_line_1: 'Cra 1 # 2-3' }),
        ],
        { table_id: '1', movement: 'create' },
      ),
    );
    const codes = (id: number) =>
      out.find((v) => v.row_id === id)?.issues.map((i) => i.code);
    expect(codes(1)).toContain('missing_legal_name');
    expect(codes(2)).toContain('name_or_document_required');
    // Half an address is a notice, not an error: the customer goes in without it (u5-23).
    expect(out.find((v) => v.row_id === 3)).toMatchObject({
      action: 'create',
      status: 'warning',
      issues: [{ code: 'missing_city', field: 'city', severity: 'warning', message: 'La dirección no se guardó: falta la ciudad' }],
    });
  });

  it('takes the name of a country, refuses what is not one, and says the contact of a company is not kept', async () => {
    const { adapter } = setup();
    const address = { first_name: 'Ana', address_line_1: 'Cra 1 # 2-3', city: 'Cali' };
    const out = await inStore(() =>
      adapter.validateRows(
        [
          row(1, { ...address, document_number: '52100001', country: 'Colombia' }),
          row(2, { ...address, document_number: '52100002', country: 'Macondo' }),
          row(3, { document_type: 'NIT', document_number: '900123456', person_type: 'JURIDICA', legal_name: 'Acme SAS', first_name: 'Rosa', last_name: 'Díaz' }),
        ],
        { table_id: '1', movement: 'create' },
      ),
    );
    const issues = (id: number) => out.find((v) => v.row_id === id)?.issues.map((i) => [i.code, i.severity]);
    expect(issues(1)).toEqual([]);
    expect(issues(2)).toEqual([['invalid_country', 'error']]);
    expect(issues(3)).toEqual([['contact_name_dropped', 'warning']]);
  });

  it('takes the single name column of a company as its legal name, in the preview and in the load', async () => {
    const { adapter } = setup();
    const company = { document_type: 'NIT', document_number: '900123456', person_type: 'Persona jurídica' };
    const rows = [
      row(1, { ...company, full_name: 'Acme SAS' }),
      row(2, company),
      row(3, { document_type: 'NIT', document_number: '1020304050', person_type: 'Persona natural', full_name: 'Ana Torres' }),
    ];
    const out = await inStore(() => adapter.validateRows(rows, { table_id: '1', movement: 'create' }));
    const codes = (id: number) => out.find((v) => v.row_id === id)?.issues.map((i) => i.code);
    expect(codes(1)).not.toContain('missing_legal_name');
    expect(codes(2)).toContain('missing_legal_name');
    expect(codes(3)).not.toContain('missing_legal_name');

    expect(withCustomerPerson(rows[0]).data).toMatchObject({ person_type: 'JURIDICA', legal_name: 'Acme SAS', full_name: 'Acme SAS' });
    expect(withCustomerPerson(rows[2]).data).toMatchObject({ person_type: 'NATURAL', full_name: 'Ana Torres' });
    expect(withCustomerPerson(rows[2]).data).not.toHaveProperty('legal_name');
    expect(rows[0].data).toEqual({ ...company, full_name: 'Acme SAS' });
  });

  it('marks a repeated document or email as a duplicate even on rows with address, like the writer', async () => {
    const { adapter } = setup();
    const withAddress = (id: number) =>
      row(id, {
        first_name: 'Ana',
        document_number: '1020',
        email: 'ana@acme.co',
        address_line_1: `Calle ${id}`,
        city: 'Bogotá',
      });
    const out = await inStore(() =>
      adapter.validateRows([withAddress(1), withAddress(2)], {
        table_id: '1',
        movement: 'create',
      }),
    );
    expect(out.map((v) => v.status)).toEqual(['error', 'error']);
    expect(out[0].issues.filter((i) => i.code === 'duplicate_in_file')).toHaveLength(2);
  });

  it('refuses to read customers without an organization in the context', async () => {
    const { adapter } = setup();
    await expect(
      adapter.validateRows([row(1, { email: 'a@b.co', first_name: 'Ana' })], {
        table_id: '1',
      }),
    ).rejects.toThrow(/organization context/);
  });
});

describe('CustomersImportTargetAdapter — before the load', () => {
  it('reads nothing before the load: the writer never edits an existing customer (the «Departamento» field is not `users.state`)', async () => {
    const { adapter, users } = setup();
    const before = await inStore(() => adapter.snapshotBefore([70], ['state', 'phone']));
    expect(before).toEqual({});
    expect(users.findMany).not.toHaveBeenCalled();
  });
});

describe('archivos corrientes de clientes (QUI-1471)', () => {
  const check = (...data: Record<string, unknown>[]) => inStore(() => setup().adapter.validateRows(data.map((d, i) => row(i + 1, d)), { table_id: '1', movement: 'create' }));

  it.each(['Cédula de ciudadanía', 'C.C.', 'Cédula', 'Pasaporte', 'cc'])('«%s» vale como tipo de documento', async (document_type) => {
    const [out] = await check({ first_name: 'Ana', last_name: 'Prueba', document_type, document_number: '1090000900' });
    expect([out.status, out.issues]).toEqual(['valid', []]);
  });

  it('lo que no es un tipo de documento se sigue diciendo, también sin número', async () => {
    const out = await check({ first_name: 'Ana', document_type: 'Carné', document_number: '1090000900' }, { first_name: 'Ana', document_type: 'Carné' }, { first_name: 'Ana', document_type: 'C.C.' });
    expect(out.map((v) => v.issues.map((i) => i.code))).toEqual([['invalid_enum'], ['invalid_enum'], []]);
  });

  it('el mismo documento, con el tipo escrito de dos formas, está repetido', async () => {
    const data = { first_name: 'Ana', document_number: '1090000900' };
    const out = await check({ ...data, document_type: 'C.C.' }, { ...data, document_type: 'CC' });
    expect(out.every((v) => v.issues.some((i) => i.code === 'duplicate_in_file'))).toBe(true);
  });

  it('una empresa con tipo «NIT» y una sola columna «Nombre» la toma como razón social', async () => {
    const data = { first_name: 'Ferretería Andina SAS', document_type: 'NIT', document_number: '900123456-8' };
    const [out] = await check(data);
    expect([out.status, out.issues]).toEqual(['valid', []]);
    expect(withCustomerPerson(row(1, data)).data).toMatchObject({ person_type: 'JURIDICA', legal_name: 'Ferretería Andina SAS' });
  });

  it('con nombres y apellidos aparte, la razón social se sigue pidiendo', async () => {
    const [out] = await check({ first_name: 'Ana', last_name: 'Prueba', document_type: 'NIT', document_number: '900123456-8' });
    expect(out.issues.map((i) => i.code)).toContain('missing_legal_name');
  });

  it('empresa con razón social y contacto en full_name avisa contact_name_dropped y activa repeatsAcrossFiles', async () => {
    const { adapter } = setup();
    expect(adapter.repeatsAcrossFiles).toBe(true);
    const [out] = await check({
      document_type: 'NIT',
      document_number: '900123456-8',
      legal_name: 'Ferretería Andina SAS',
      full_name: 'Carlos Gómez',
    });
    expect(out.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: 'full_name', code: 'contact_name_dropped', severity: 'warning' }),
      ]),
    );
  });

  it('CustomersExistingWriter emite names_not_used aunque la fila traiga legal_name (M11)', () => {
    const writer = new CustomersExistingWriter({
      document: { type: 'document_type', number: 'document_number' },
      tracked: [],
      rowDocument: () => ({ type: 'NIT', number: '900123456', dv: '8' }),
      withPerson: (r) => r,
      otherStoreCustomer: async () => null,
    } as never);
    const record = {
      id: 12,
      person_type: 'JURIDICA',
      first_name: null,
      last_name: null,
      legal_name: 'Ferretería Andina SAS',
      document_type: 'NIT',
      document_number: '900123456-8',
      email: null,
      phone: null,
      state: 'active',
      addresses: [],
      store_users: [],
    };
    const patch = (writer as any).patchOf(
      {
        id: 1,
        row_ref: '1:s1:2',
        row_number: 2,
        existing_id: 12,
        existing_choice: 'update',
        data: { legal_name: 'Ferretería Andina SAS', full_name: 'Carlos Gómez' },
        raw: {},
      },
      record,
      { mapped: new Set(['legal_name', 'full_name']) },
      { snapshot: { store_id: 10, organization_id: 1 } },
    );
    expect(patch.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: 'full_name', code: 'names_not_used', severity: 'warning' }),
      ]),
    );
  });
});
