import type { Provider } from '@nestjs/common';
import { MappingCacheService } from '../mapping-cache.service';
import { ImportCascadePersistenceService } from './cascade-persistence.service';
import { ImportCascadeService } from './import-cascade.service';
import { ImportSourceProfileRegistry } from './source-profiles';
import { CascadeTargetCatalog, RegistryCascadeTargetCatalog } from './target-catalog';

/**
 * Providers of the classification cascade (u2-02). They go in the module
 * that owns `ImportTargetRegistry` (`ImportsModule`), next to
 * `ImportAiModule` in its imports, so the catalog reads the SAME registry the
 * target adapters fill. The analysis lane (u2-03) adds them there; u2-12
 * registers its source profiles on `ImportSourceProfileRegistry`.
 * Global dependencies: Prisma, the classifier client (AI engine), Audit.
 */
export const IMPORT_CASCADE_PROVIDERS: Provider[] = [
  MappingCacheService,
  ImportSourceProfileRegistry,
  ImportCascadePersistenceService,
  ImportCascadeService,
  { provide: CascadeTargetCatalog, useClass: RegistryCascadeTargetCatalog },
];
