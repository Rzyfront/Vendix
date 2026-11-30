import { Module } from '@nestjs/common';
import { OrganizationsController } from './organizations.controller';
import { OrganizationsService } from './organizations.service';
import { PrismaModule } from '../../../prisma/prisma.module';
import { ResponseModule } from '@common/responses/response.module';
import { DefaultPanelUIModule } from '@common/services/default-panel-ui.module';
import { OrgInventoryModule } from '../inventory/inventory.module';
import { StoresModule } from '../stores/stores.module';

@Module({
  imports: [
    PrismaModule,
    ResponseModule,
    DefaultPanelUIModule,
    OrgInventoryModule,
    // QUI-1034: la Ganancia del panel sale del mismo resumen que Mis Tiendas.
    StoresModule,
  ],
  controllers: [OrganizationsController],
  providers: [OrganizationsService],
  exports: [OrganizationsService],
})
export class OrganizationsModule {}
