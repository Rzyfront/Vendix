jest.mock('bullmq', () => jest.requireActual('../imports/apply/import-apply.fakes-spec').bullmqDouble());

import type { TestingModule } from '@nestjs/testing';
import { bulkImportApp } from '../imports/apply/import-apply.module.fakes-spec';
import { isApplyCapableHandler } from '../imports/apply/import-apply.types';
import type { ImportTargetKey } from '../imports/contracts/imports-contract';
import { ImportTargetRegistry } from '../imports/registry/import-target-registry';

/**
 * u6-25 · los destinos del importador quedan montados en la aplicación
 * (odd/tasks/importador-universal.md §3.5, §16.3).
 *
 * Como dueño de una tienda que confirma una importación, quiero que Vendix
 * pueda cargar productos, clientes, proveedores e inventario, para que
 * «Cargar» no responda «Este destino todavía no se puede cargar».
 *
 * The REAL `BulkImportModule` with everything it imports and its
 * `onModuleInit`; no database is opened.
 */
/** Services of the `@Global()` modules of the application, plus two optional tokens of Nest. */
const PROVIDED_GLOBALLY = [
  'AccessAuditLogger',
  'AccessGateModeService',
  'AiJobMonitorService',
  'AiScanHandlerRegistry',
  'AiScanJobService',
  'AuthModuleOptions',
  'CostingMethodResolverService',
  'CostingService',
  'DianSecretEnvelopeService',
  'EncryptionService',
  'Function',
  'PlanSwitchesService',
  'PlatformAlertService',
  'PlatformIncidentService',
  'PwaCacheService',
  'S3PathHelper',
  'S3Service',
  'StaffProvisioningService',
  'StoreModuleGateService',
  'TechnicalKeyVaultService',
  'VatResponsibilityService',
];

describe('BulkImportModule · import targets', () => {
  jest.setTimeout(120_000);
  let app: TestingModule;
  let mocked: string[];

  beforeAll(async () => {
    ({ app, mocked } = await bulkImportApp());
  });

  afterAll(async () => {
    await app?.close();
  });

  it.each<ImportTargetKey>(['products', 'customers', 'suppliers', 'memberships', 'inventory_adjustments'])(
    '%s is registered and can load',
    (key) => {
      const registry = app.get(ImportTargetRegistry, { strict: false });
      expect(registry.has(key)).toBe(true);
      expect(isApplyCapableHandler(registry.get(key))).toBe(true);
    },
  );

  // A module that forgets an import would get a double here and break the application at boot.
  it('only the services the application provides globally are doubles', () => {
    expect([...mocked].sort()).toEqual(PROVIDED_GLOBALLY);
  });
});
