import { Injectable, OnModuleInit } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { MenuItemsBulkImportHandler } from '../../bulk-import/handlers/menu-items-bulk-import.handler';
import { RecipesBulkImportHandler } from '../../bulk-import/handlers/recipes-bulk-import.handler';
import { ServicesBulkImportHandler } from '../../bulk-import/handlers/services-bulk-import.handler';
import { BulkColumnMapperService } from '../../bulk-import/services/bulk-column-mapper.service';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import {
  MenuItemsImportTarget,
  RecipesImportTarget,
  ServicesImportTarget,
  ServiceStationsImportTarget,
} from './bulk-import-target.handler';
import { MenuItemsImportTargetAdapter } from './menu-items-import-target.adapter';
import { RecipesImportTargetAdapter } from './recipes-import-target.adapter';
import { ServiceStationsImportTargetAdapter } from './service-stations-import-target.adapter';
import { ServicesImportTargetAdapter } from './services-import-target.adapter';

/**
 * Registers the dishes, recipes, service plans and service stations targets
 * of the universal importer (u3-07, §5.3.1) over the legacy writers of
 * `BulkImportModule`, untouched.
 *
 * Provider of `BulkImportModule` (§16.3): the handlers it wraps are providers
 * of that module and are not exported, and `BulkImportModule` already imports
 * `ImportsModule` (the opposite would be a cycle). The parent adds the
 * provider line when it integrates the unit and runs `prisma-singleton:audit`.
 */
@Injectable()
export class RestaurantImportTargetsRegistrar implements OnModuleInit {
  constructor(
    private readonly registry: ImportTargetRegistry,
    private readonly prisma: StorePrismaService,
    private readonly menuItems: MenuItemsBulkImportHandler,
    private readonly recipes: RecipesBulkImportHandler,
    private readonly services: ServicesBulkImportHandler,
    private readonly mapper: BulkColumnMapperService,
  ) {}

  onModuleInit(): void {
    this.registry.register(
      new MenuItemsImportTarget(new MenuItemsImportTargetAdapter(this.menuItems, this.prisma)),
    );
    this.registry.register(
      new RecipesImportTarget(new RecipesImportTargetAdapter(this.recipes, this.prisma)),
    );
    this.registry.register(
      new ServicesImportTarget(new ServicesImportTargetAdapter(this.services, this.prisma, this.mapper)),
    );
    this.registry.register(
      new ServiceStationsImportTarget(new ServiceStationsImportTargetAdapter(this.services, this.prisma)),
    );
  }
}
