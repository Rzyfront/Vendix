import { Module, OnModuleInit } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import { createBulkImportTools } from '../../../ai-engine/tools/domains/bulk-import.tools';
import { BulkUploadsModule } from '../bulk-uploads/bulk-uploads.module';
import { ProductsModule } from '../products/products.module';
import { CustomersModule } from '../customers/customers.module';
import { PayrollModule } from '../payroll/payroll.module';
import { MembershipsModule } from '../memberships/memberships.module';
import { InventoryModule } from '../inventory/inventory.module';
import { MenusModule } from '../menus/menus.module';
import { RecipesModule } from '../recipes/recipes.module';
import { ReservationsModule } from '../reservations/reservations.module';
import { ServiceAllocationModule } from '../reservations/service-allocation.module';
import { ServiceStationsModule } from '../service-stations/service-stations.module';
import { BulkImportController } from './bulk-import.controller';
import { BulkImportService } from './services/bulk-import.service';
import { BulkImportSessionService } from './services/bulk-import-session.service';
import { BulkColumnMapperService } from './services/bulk-column-mapper.service';
import { ProductsBulkImportHandler } from './handlers/products-bulk-import.handler';
import { CustomersBulkImportHandler } from './handlers/customers-bulk-import.handler';
import { SuppliersBulkImportHandler } from './handlers/suppliers-bulk-import.handler';
import { MenuItemsBulkImportHandler } from './handlers/menu-items-bulk-import.handler';
import { RecipesBulkImportHandler } from './handlers/recipes-bulk-import.handler';
import { ServicesBulkImportHandler } from './handlers/services-bulk-import.handler';
import { EmployeesBulkImportHandler } from './handlers/employees-bulk-import.handler';
import { MembershipsBulkImportHandler } from './handlers/memberships-bulk-import.handler';

/**
 * Generic bulk-import module (F1 + F2 + F4 + F7).
 *
 * `StorePrismaService`, `REDIS_CLIENT`, `VexiAttachmentsService` and
 * `AIToolRegistry` come from `@Global()` modules (`PrismaModule`, `RedisModule`,
 * `AIEngineModule`), so none of them are redeclared here.
 */
@Module({
  imports: [
    ResponseModule,
    BulkUploadsModule,
    ProductsModule,
    CustomersModule,
    PayrollModule,
    MembershipsModule,
    InventoryModule,
    MenusModule,
    RecipesModule,
    ReservationsModule,
    // ServicePlansService (plan configuration of imported services).
    ServiceAllocationModule,
    ServiceStationsModule,
  ],
  controllers: [BulkImportController],
  providers: [
    BulkColumnMapperService,
    BulkImportSessionService,
    BulkImportService,
    ProductsBulkImportHandler,
    CustomersBulkImportHandler,
    SuppliersBulkImportHandler,
    MenuItemsBulkImportHandler,
    RecipesBulkImportHandler,
    ServicesBulkImportHandler,
    EmployeesBulkImportHandler,
    MembershipsBulkImportHandler,
  ],
  exports: [BulkImportService, BulkColumnMapperService],
})
export class BulkImportModule implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly bulkImportService: BulkImportService,
    private readonly productsHandler: ProductsBulkImportHandler,
    private readonly customersHandler: CustomersBulkImportHandler,
    private readonly suppliersHandler: SuppliersBulkImportHandler,
    private readonly menuItemsHandler: MenuItemsBulkImportHandler,
    private readonly recipesHandler: RecipesBulkImportHandler,
    private readonly servicesHandler: ServicesBulkImportHandler,
    private readonly employeesHandler: EmployeesBulkImportHandler,
    private readonly membershipsHandler: MembershipsBulkImportHandler,
  ) {}

  onModuleInit(): void {
    this.bulkImportService.registerHandler(this.productsHandler);
    this.bulkImportService.registerHandler(this.customersHandler);
    this.bulkImportService.registerHandler(this.suppliersHandler);
    this.bulkImportService.registerHandler(this.menuItemsHandler);
    this.bulkImportService.registerHandler(this.recipesHandler);
    this.bulkImportService.registerHandler(this.servicesHandler);
    this.bulkImportService.registerHandler(this.employeesHandler);
    this.bulkImportService.registerHandler(this.membershipsHandler);
    this.toolRegistry.registerMany(
      createBulkImportTools({ bulkImport: this.bulkImportService }),
    );
  }
}
