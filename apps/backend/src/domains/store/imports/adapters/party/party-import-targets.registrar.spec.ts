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
import { PartyImportTargetsRegistrar } from './party-import-targets.registrar';
import { isPartyImportRunnerHooks } from './party-import-target.adapter';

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

describe('PartyImportTargetsRegistrar', () => {
  it('registers the three party targets with their writer permissions', () => {
    const registry = new ImportTargetRegistry();
    new PartyImportTargetsRegistrar(
      registry,
      {} as StorePrismaService,
      handler('customers', 'store:customers:create') as unknown as CustomersBulkImportHandler,
      handler('suppliers', 'store:inventory:suppliers:create') as unknown as SuppliersBulkImportHandler,
      handler('memberships', 'store:memberships:bulk_import') as unknown as MembershipsBulkImportHandler,
    ).onModuleInit();

    expect(registry.loadOrder(['memberships', 'customers'])).toEqual([
      'customers',
      'memberships',
    ]);
    expect(registry.require('suppliers').requiredPermission).toBe(
      'store:inventory:suppliers:create',
    );
    expect(registry.require('memberships').requiredPermission).toBe(
      'store:memberships:bulk_import',
    );
  });

  it('the three registered targets expose the runner hooks (reactivation and collateral items)', () => {
    const registry = new ImportTargetRegistry();
    new PartyImportTargetsRegistrar(
      registry,
      {} as StorePrismaService,
      handler('customers', 'store:customers:create') as unknown as CustomersBulkImportHandler,
      handler('suppliers', 'store:inventory:suppliers:create') as unknown as SuppliersBulkImportHandler,
      handler('memberships', 'store:memberships:bulk_import') as unknown as MembershipsBulkImportHandler,
    ).onModuleInit();

    for (const key of ['customers', 'suppliers', 'memberships']) {
      expect(isPartyImportRunnerHooks(registry.require(key))).toBe(true);
    }
    expect(isPartyImportRunnerHooks(handler('x', 'y'))).toBe(false);
  });
});
