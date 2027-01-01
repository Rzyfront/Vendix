import { EmployeesImportTarget } from '../../../adapters/employees.import-target';
import { InventoryAdjustmentsImportTarget } from '../../../adapters/inventory-adjustments.import-target';
import { LayawayOpeningImportTarget } from '../../../adapters/layaway/layaway-opening.import-target';
import { CustomersImportTargetAdapter } from '../../../adapters/party/customers-import-target.adapter';
import { CustomersImportTarget, SuppliersImportTarget } from '../../../adapters/party/party-import-target.handler';
import { SuppliersImportTargetAdapter } from '../../../adapters/party/suppliers-import-target.adapter';
import { ProductsImportTargetAdapter } from '../../../adapters/products-import-target.adapter';
import { IMPORT_DEFERRED_KINDS } from '../../../contracts/imports-contract';
import { TableNormalizer } from '../../../normalize/table-normalizer';
import { ImportTargetRegistry } from '../../../registry/import-target-registry';
import type { CascadeTableResult } from '../cascade.types';
import { ImportCascadeService } from '../import-cascade.service';
import { RegistryCascadeTargetCatalog } from '../target-catalog';

/** The cascade with the modules of an everyday import, without AI nor database: what a sheet is taken for by its titles and rows. */
const inner = (entity: string) => ({ entity, requiredPermission: `store:${entity}:create`, templateColumns: () => [] }) as never;

function service(): ImportCascadeService {
  const registry = new ImportTargetRegistry();
  registry.register(new CustomersImportTarget(new CustomersImportTargetAdapter(inner('customers'), {} as never)));
  registry.register(new SuppliersImportTarget(new SuppliersImportTargetAdapter(inner('suppliers'), {} as never)));
  registry.register(new ProductsImportTargetAdapter(inner('products'), {} as never, {} as never, {} as never));
  registry.register(new InventoryAdjustmentsImportTarget({} as never, {} as never));
  registry.register(new EmployeesImportTarget({} as never, {} as never));
  registry.register(new LayawayOpeningImportTarget({} as never));
  return new ImportCascadeService(new RegistryCascadeTargetCatalog(registry), {} as never, {} as never, undefined, undefined, IMPORT_DEFERRED_KINDS);
}
const cascade = service();

export async function classifySheet(sheet: string, headers: string, ...rows: string[]): Promise<CascadeTableResult> {
  const cells = [headers, ...rows].map((line) => line.split(', '));
  const [table] = new TableNormalizer({ today: '2026-12-31' }).normalize({ table_key: 's1', locator: sheet, rows: cells });
  const { tables } = await cascade.classify({
    run_id: 1, run_public_id: 'p', revision: 0, attempt: 1, store_id: 1, organization_id: 1, today: '2026-12-31', ai_disabled: true,
    tables: [{ table_id: 's1', source_id: 1, table_key: 's1', locator: sheet, sheet_name: sheet, format: 'sheet', table }],
  } as never);
  return tables[0];
}
