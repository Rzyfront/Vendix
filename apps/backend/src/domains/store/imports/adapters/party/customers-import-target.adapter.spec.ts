import { RequestContextService } from '@common/context/request-context.service';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import type { BulkImportEntityHandler } from '../../../bulk-import/bulk-import.types';
import { BULK_ENTITY_PROFILES } from '../../../bulk-import/services/bulk-column-mapper.service';
import type {
  ImportRunItem,
  ImportStagingRow,
} from '../../contracts/imports-contract';
import { CustomersImportTargetAdapter } from './customers-import-target.adapter';

/**
 * T0.4 · f0-08 (odd/tasks/importador-universal.md, S4 · S7 · §4.2, §9.2).
 *
 * Como dueño de una tienda que importa su base de clientes en el Importador,
 * quiero que un cliente que ya existe en la organización (por documento —NIT
 * sin su DV— o por correo) se reconozca, que un NIT con el DV equivocado se
 * marque antes de cargar, y que al deshacer la importación un cliente creado
 * solo se archive si nadie lo usó (ventas, membresías activas, otra tienda),
 * para no duplicar clientes ni romper ventas ya hechas.
 *
 * Pasos en pantalla: Importador → subir «clientes.xlsx» → Revisar: la fila
 * con «900.123.456-8» aparece como «Actualizar» (ya existe); la fila con
 * «900.123.456-1» muestra «El dígito de verificación…». Historial → Deshacer:
 * un cliente con ventas queda «Ya se usó en ventas; no se archiva».
 */

type Mock = jest.Mock;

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
  const queryRaw: Mock = jest.fn().mockResolvedValue([{ found: false }]);
  const prisma: Record<string, unknown> = {
    users,
    import_staging_rows: staging,
    $queryRaw: queryRaw,
    withoutScope: () => ({ $queryRaw: jest.fn().mockResolvedValue([]) }),
    $transaction: jest.fn(),
  };
  (prisma.$transaction as Mock).mockImplementation(
    (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
  );

  const adapter = new CustomersImportTargetAdapter(
    inner,
    prisma as unknown as StorePrismaService,
  );
  return { adapter, users, staging, queryRaw };
}

const ctx = {
  user_id: 5,
  organization_id: 11,
  store_id: 22,
  is_super_admin: false,
  is_owner: true,
};
const inStore = <T>(fn: () => Promise<T>): Promise<T> =>
  RequestContextService.runIsolated(ctx, fn);

const row = (
  id: number,
  data: Record<string, unknown>,
): ImportStagingRow => ({
  id,
  table_id: 't1',
  row_ref: `Hoja1!${id}`,
  row_number: id,
  data,
  action: 'create',
  status: 'valid',
  existing_id: null,
  issues: [],
});

const item = (extra: Partial<ImportRunItem> = {}): ImportRunItem => ({
  run_id: 1,
  store_id: 22,
  entity: 'customers',
  entity_id: 70,
  action: 'created',
  before: null,
  after_hash: null,
  receipt: null,
  reverted_at: null,
  ...extra,
});

const sqlText = (call: unknown[]): string =>
  ((call[0] as { strings: string[] }).strings ?? []).join('?');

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

describe('CustomersImportTargetAdapter — validateRows', () => {
  it('matches a NIT written with dots and DV against the stored number, inside the organization', async () => {
    const { adapter, users } = setup();
    users.findMany.mockResolvedValue([
      { id: 70, document_type: 'NIT', document_number: '900123456', email: null },
    ]);

    const [v] = await inStore(() =>
      adapter.validateRows(
        [
          row(1, {
            document_number: '900.123.456-8',
            person_type: 'JURIDICA',
            legal_name: 'Acme SAS',
          }),
        ],
        { table_id: 't1', movement: 'upsert' },
      ),
    );

    expect(v).toMatchObject({ row_id: 1, action: 'update', existing_id: 70 });
    const where = users.findMany.mock.calls[0][0].where;
    expect(where.AND[1]).toEqual({
      organization_id: 11,
      user_roles: { some: { roles: { name: 'customer' } } },
    });
    // The enum column gets an exact match; the number keeps the insensitive one.
    const keyFilter = JSON.stringify(where.AND[0]);
    expect(keyFilter).toContain('"document_type":"NIT"');
    expect(keyFilter).toContain('"equals":"900123456"');
    expect(keyFilter).toContain('"state":{"not":"archived"}');
  });

  it('flags a NIT whose DV does not match the DIAN modulo 11', async () => {
    const { adapter } = setup();
    const [v] = await inStore(() =>
      adapter.validateRows(
        [row(1, { document_type: 'NIT', document_number: '900123456-1', legal_name: 'Acme SAS' })],
        { table_id: 't1', movement: 'create' },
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
        { table_id: 't1', movement: 'create' },
      ),
    );
    const codes = (id: number) =>
      out.find((v) => v.row_id === id)?.issues.map((i) => i.code);
    expect(codes(1)).toContain('missing_legal_name');
    expect(codes(2)).toContain('name_or_document_required');
    expect(codes(3)).toContain('missing_city');
  });

  it('accepts a repeated document on rows with address (another location) but not without it', async () => {
    const { adapter } = setup();
    const withAddress = (id: number) =>
      row(id, {
        first_name: 'Ana',
        document_number: '1020',
        address_line_1: `Calle ${id}`,
        city: 'Bogotá',
      });
    const locations = await inStore(() =>
      adapter.validateRows([withAddress(1), withAddress(2)], {
        table_id: 't1',
        movement: 'create',
      }),
    );
    expect(locations.map((v) => v.status)).toEqual(['valid', 'valid']);

    const twins = await inStore(() =>
      adapter.validateRows(
        [
          row(1, { first_name: 'Ana', document_number: '1020' }),
          row(2, { first_name: 'Ana', document_number: '1020' }),
        ],
        { table_id: 't1', movement: 'create' },
      ),
    );
    expect(twins.map((v) => v.status)).toEqual(['error', 'error']);
    expect(twins[0].issues[0].code).toBe('duplicate_in_file');
  });

  it('refuses to read customers without an organization in the context', async () => {
    const { adapter } = setup();
    await expect(
      adapter.validateRows([row(1, { email: 'a@b.co', first_name: 'Ana' })], {
        table_id: 't1',
      }),
    ).rejects.toThrow(/organization context/);
  });
});

describe('CustomersImportTargetAdapter — revert', () => {
  it('blocks archiving a customer that already has sales in the organization', async () => {
    const { adapter, users, queryRaw } = setup();
    users.findMany.mockResolvedValue([{ id: 70 }]);
    queryRaw.mockResolvedValueOnce([{ found: true }]);

    const outcome = await inStore(() => adapter.revert(item()));

    expect(outcome).toEqual({
      status: 'blocked',
      reason: 'used_downstream',
      message: 'Ya se usó en ventas; no se archiva.',
    });
    expect(sqlText(queryRaw.mock.calls[0])).toContain('FROM "orders" WHERE "customer_id"');
    expect(users.updateMany).not.toHaveBeenCalled();
  });

  it('blocks when the customer has an active membership or is linked to another store', async () => {
    const { adapter, users, queryRaw } = setup();
    users.findMany.mockResolvedValue([{ id: 70 }]);
    queryRaw.mockImplementation((sql: { strings: string[]; values: unknown[] }) =>
      Promise.resolve([
        { found: sql.strings.join('?').includes('"store_users"') },
      ]),
    );

    const outcome = await inStore(() => adapter.revert(item()));

    expect(outcome.message).toBe(
      'Ya se usó en otra tienda de la organización; no se archiva.',
    );
    const storeUsersCall = queryRaw.mock.calls.find((c) =>
      sqlText(c).includes('"store_users"'),
    );
    expect(storeUsersCall?.[0].values).toEqual([70, 22]);
    const memberships = queryRaw.mock.calls.find((c) =>
      sqlText(c).includes('"memberships"'),
    );
    expect(sqlText(memberships!)).toContain(
      "status NOT IN ('cancelled', 'expired')",
    );
  });

  it('archives an unused created customer through the tenant filter', async () => {
    const { adapter, users } = setup();
    users.findMany.mockResolvedValue([{ id: 70 }]);

    const outcome = await inStore(() => adapter.revert(item()));

    expect(outcome).toEqual({ status: 'reverted' });
    expect(users.updateMany).toHaveBeenCalledWith({
      where: {
        AND: [
          { id: 70 },
          {
            organization_id: 11,
            user_roles: { some: { roles: { name: 'customer' } } },
          },
        ],
      },
      data: { state: 'archived' },
    });
  });

  it('does not touch a customer of another organization', async () => {
    const { adapter, users, queryRaw } = setup();
    // The tenant filter hides it: the scoped read finds nothing.
    users.findMany.mockResolvedValue([]);

    const outcome = await inStore(() => adapter.revert(item()));

    expect(outcome).toMatchObject({ status: 'skipped', reason: 'not_found' });
    expect(queryRaw).not.toHaveBeenCalled();
    expect(users.updateMany).not.toHaveBeenCalled();
  });

  it('reports that an updated customer only received a location', async () => {
    const { adapter, users } = setup();
    const outcome = await inStore(() =>
      adapter.revert(item({ action: 'updated', before: { phone: '1' }, after_hash: 'x' })),
    );
    expect(outcome.status).toBe('skipped');
    expect(outcome.message).toContain('solo agregó una dirección');
    expect(users.updateMany).not.toHaveBeenCalled();
  });
});
