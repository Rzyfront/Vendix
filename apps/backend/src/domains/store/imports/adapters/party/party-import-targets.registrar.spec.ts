import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import type { CustomersBulkImportHandler } from '../../../bulk-import/handlers/customers-bulk-import.handler';
import type { MembershipsBulkImportHandler } from '../../../bulk-import/handlers/memberships-bulk-import.handler';
import type { SuppliersBulkImportHandler } from '../../../bulk-import/handlers/suppliers-bulk-import.handler';
import { ImportTargetRegistry } from '../../registry/import-target-registry';

// The writers are only DI tokens here; their module graph is not loaded.
jest.mock('../../../bulk-import/handlers/customers-bulk-import.handler', () => ({
  CustomersBulkImportHandler: class {},
}));
jest.mock('../../../bulk-import/handlers/suppliers-bulk-import.handler', () => ({
  SuppliersBulkImportHandler: class {},
}));
jest.mock('../../../bulk-import/handlers/memberships-bulk-import.handler', () => ({
  MembershipsBulkImportHandler: class {},
}));
jest.mock('../../../customers/customers.service', () => ({
  CustomersService: class {},
}));
import type { CustomersService } from '../../../customers/customers.service';
import { PartyImportTargetsRegistrar } from './party-import-targets.registrar';
import { isApplyCapableHandler } from '../../apply/import-apply.types';

/**
 * T0.4 · f0-08: al arrancar la app, clientes, proveedores y socios quedan
 * registrados en el Importador, y una importación con clientes y socios carga
 * primero los clientes (los socios los reutilizan).
 */
const handler = (entity: string, permission: string) => ({
  entity,
  defaultUploadType: entity,
  defaultApplyEndpoint: `store/bulk-import/${entity}/apply`,
  requiredPermission: permission,
  dryRun: jest.fn(),
  applyPage: jest.fn(),
});

function registered(): ImportTargetRegistry {
  const registry = new ImportTargetRegistry();
  new PartyImportTargetsRegistrar(
    registry,
    {} as StorePrismaService,
    handler('customers', 'store:customers:create') as unknown as CustomersBulkImportHandler,
    handler('suppliers', 'store:inventory:suppliers:create') as unknown as SuppliersBulkImportHandler,
    handler('memberships', 'store:memberships:bulk_import') as unknown as MembershipsBulkImportHandler,
    {} as CustomersService,
  ).onModuleInit();
  return registry;
}

describe('PartyImportTargetsRegistrar', () => {
  it('registers the three party targets with their permission per movement (§5.5)', () => {
    const registry = registered();
    expect(registry.loadOrder(['memberships', 'customers'])).toEqual([
      'customers',
      'memberships',
    ]);
    expect(registry.require('customers').requiredPermission).toEqual({
      create: ['store:customers:create'],
      upsert: ['store:customers:create', 'store:customers:update'],
    });
    expect(registry.require('suppliers').requiredPermission).toEqual({
      create: ['store:inventory:suppliers:create'],
      update: ['store:inventory:suppliers:create', 'store:inventory:suppliers:update'],
      upsert: ['store:inventory:suppliers:create', 'store:inventory:suppliers:update'],
    });
    expect(registry.require('memberships').requiredPermission).toEqual({
      create: ['store:memberships:create', 'store:customers:create'],
    });
  });

  it('the three are v2 handlers the load runner accepts: page atomicity, best effort undo', () => {
    const registry = registered();
    for (const key of ['customers', 'suppliers', 'memberships'] as const) {
      const target = registry.require(key);
      expect(isApplyCapableHandler(target)).toBe(true);
      expect(target).toMatchObject({ atomicity: 'page', undo: 'best_effort' });
    }
  });

  it('what an adapter declares for the undo reaches the engine, which only sees the registered handler (§9.5)', async () => {
    const registry = registered();
    const declares: string[] = [];
    for (const key of ['customers', 'suppliers', 'memberships'] as const) {
      const target = registry.require(key) as unknown as {
        adapter: { revertReferences?: jest.Mock };
        revertReferences?: (items: unknown[], ctx: unknown) => Promise<unknown>;
      };
      if (!target.adapter.revertReferences) continue;
      declares.push(key);
      const used = [{ item_id: 1, entity: 'membership_plans', entity_id: 50 }];
      target.adapter.revertReferences = jest.fn().mockResolvedValue(used);
      const items = [{ id: 1 }];
      const ctx = { tx: {} };
      expect(await target.revertReferences?.(items, ctx)).toBe(used);
      expect(target.adapter.revertReferences).toHaveBeenCalledWith(items, ctx);
    }
    expect(declares).toEqual(['memberships']);
  });
});
