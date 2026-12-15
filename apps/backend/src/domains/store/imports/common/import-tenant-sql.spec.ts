import { Prisma } from '@prisma/client';
import {
  ImportTenantScopeError,
  importScopedExecuteRaw,
  importScopedQueryRaw,
  importScopedSql,
  importScopedTx,
  tenantSql,
  tenantWhere,
  type ImportTenantScope,
} from './import-tenant-sql';

/**
 * Como dueño de una tienda que importa datos, quiero que ninguna consulta del
 * Importador pueda leer o escribir filas de otra tienda u organización, para
 * que mis datos nunca se mezclen con los de otro negocio (§4.5).
 *
 * El scope de StorePrismaService no alcanza `$transaction`, SQL crudo,
 * `upsert`, `findFirstOrThrow` ni `findUniqueOrThrow`: el helper exige el
 * tenant explícito en compilación y en ejecución.
 */
describe('import-tenant-sql', () => {
  describe('tenantSql', () => {
    it('builds the store_id predicate as a bound parameter', () => {
      const fragment = tenantSql({ store_id: 7 });
      expect(fragment.sql).toBe('"store_id" = ?');
      expect(fragment.values).toEqual([7]);
    });

    it('builds the organization_id predicate, qualified by alias', () => {
      const fragment = tenantSql({ organization_id: 3 }, 'r');
      expect(fragment.sql).toBe('"r"."organization_id" = ?');
      expect(fragment.values).toEqual([3]);
    });

    it.each([
      ['missing scope', undefined],
      ['empty scope', {}],
      ['zero store', { store_id: 0 }],
      ['negative org', { organization_id: -1 }],
      ['non-integer', { store_id: 1.5 }],
      ['string id', { store_id: '7' }],
      ['both tenants', { store_id: 1, organization_id: 2 }],
    ])('throws without a valid tenant (%s)', (_label, scope) => {
      expect(() => tenantSql(scope as unknown as ImportTenantScope)).toThrow(
        ImportTenantScopeError,
      );
    });

    it('rejects an unsafe alias', () => {
      expect(() => tenantSql({ store_id: 1 }, 'r; DROP TABLE x')).toThrow(
        ImportTenantScopeError,
      );
    });

    it('does not compile without a tenant', () => {
      // @ts-expect-error a scope without store_id/organization_id must not compile
      expect(() => tenantSql({})).toThrow(ImportTenantScopeError);
      // @ts-expect-error both tenants at once must not compile
      expect(() => tenantSql({ store_id: 1, organization_id: 2 })).toThrow(
        ImportTenantScopeError,
      );
    });
  });

  describe('importScopedSql', () => {
    it('accepts a query that interpolates the tenant fragment', () => {
      const query = importScopedSql`SELECT id FROM import_runs WHERE ${tenantSql({ store_id: 9 })} AND id = ${5}`;
      expect(query.sql).toBe(
        'SELECT id FROM import_runs WHERE "store_id" = ? AND id = ?',
      );
      expect(query.values).toEqual([9, 5]);
    });

    it('throws for a query without store_id / organization_id', () => {
      expect(
        () => importScopedSql`SELECT id FROM import_runs WHERE id = ${5}`,
      ).toThrow(ImportTenantScopeError);
    });

    it('throws when the tenant is a hand-written fragment', () => {
      const forged = Prisma.sql`"store_id" = ${9}`;
      expect(
        () => importScopedSql`SELECT id FROM import_runs WHERE ${forged}`,
      ).toThrow(ImportTenantScopeError);
    });
  });

  describe('importScopedQueryRaw / importScopedExecuteRaw', () => {
    const tx = () => ({
      $queryRaw: jest.fn().mockResolvedValue([{ id: 1 }]),
      $executeRaw: jest.fn().mockResolvedValue(2),
    });

    it('runs a scoped query', async () => {
      const client = tx();
      const query = importScopedSql`SELECT id FROM import_runs WHERE ${tenantSql({ store_id: 1 })}`;
      await expect(importScopedQueryRaw(client, query)).resolves.toEqual([
        { id: 1 },
      ]);
      await expect(importScopedExecuteRaw(client, query)).resolves.toBe(2);
      expect(client.$queryRaw).toHaveBeenCalledWith(query);
    });

    it('does not compile and throws for an unscoped Prisma.sql', async () => {
      const client = tx();
      const unscoped = Prisma.sql`DELETE FROM import_staging_rows WHERE id = ${1}`;
      // @ts-expect-error a plain Prisma.sql is not an ImportScopedSql
      expect(() => importScopedExecuteRaw(client, unscoped)).toThrow(
        ImportTenantScopeError,
      );
      // @ts-expect-error a plain Prisma.sql is not an ImportScopedSql
      expect(() => importScopedQueryRaw(client, unscoped)).toThrow(
        ImportTenantScopeError,
      );
      expect(client.$executeRaw).not.toHaveBeenCalled();
      expect(client.$queryRaw).not.toHaveBeenCalled();
    });
  });

  describe('tenantWhere', () => {
    it('adds the explicit tenant predicate to an upsert / findFirstOrThrow where', () => {
      expect(tenantWhere({ store_id: 4 }, { sku: 'A-1' })).toEqual({
        sku: 'A-1',
        store_id: 4,
      });
      expect(
        tenantWhere({ organization_id: 2 }, { code: '1105' }),
      ).toEqual({ code: '1105', organization_id: 2 });
    });

    it('throws when the where already points to another tenant', () => {
      expect(() =>
        tenantWhere({ store_id: 4 }, { sku: 'A-1', store_id: 5 }),
      ).toThrow(ImportTenantScopeError);
    });

    it('throws without a tenant', () => {
      expect(() =>
        tenantWhere(undefined as unknown as ImportTenantScope, { sku: 'A' }),
      ).toThrow(ImportTenantScopeError);
    });
  });

  describe('importScopedTx', () => {
    it('opens the transaction and hands the tenant fragment to the callback', async () => {
      const inner = { marker: 'tx' };
      const client = {
        $transaction: jest.fn((fn: (t: unknown) => Promise<unknown>) =>
          fn(inner),
        ),
      };
      const result = await importScopedTx(
        client,
        { store_id: 11 },
        async (tx, tenant) => {
          expect(tx).toBe(inner);
          expect(tenant.values).toEqual([11]);
          return 'ok';
        },
        { timeout: 15000, maxWait: 5000 },
      );
      expect(result).toBe('ok');
      expect(client.$transaction).toHaveBeenCalledWith(expect.any(Function), {
        timeout: 15000,
        maxWait: 5000,
      });
    });

    it('throws before opening a transaction without a tenant', async () => {
      const client = { $transaction: jest.fn() };
      await expect(
        importScopedTx(
          client,
          {} as unknown as ImportTenantScope,
          async () => 'never',
        ),
      ).rejects.toBeInstanceOf(ImportTenantScopeError);
      expect(client.$transaction).not.toHaveBeenCalled();
    });
  });
});
