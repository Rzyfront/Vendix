import { Module } from '@nestjs/common';
import { ServiceIndustryGuard } from '../../../common/guards/service-industry.guard';
import { ResponseModule } from '@common/responses/response.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { SettingsModule } from '../settings/settings.module';
import { ServiceSessionsController } from './service-sessions.controller';
import { ServiceSessionOrderCancelledListener } from './listeners/service-session-order-cancelled.listener';
import { ServiceSessionsService } from './service-sessions.service';
import { ServiceAllocationModule } from '../reservations/service-allocation.module';
import { ServiceSessionAccessModule } from '../../ecommerce/service-sessions/service-session-access.module';
import { EmailModule } from '../../../email/email.module';
import { DataCollectionModule } from '../data-collection/data-collection.module';
import { InventoryModule } from '../inventory/inventory.module';
import { ServiceDepositsModule } from '../service-deposits/service-deposits.module';
import { OrderFlowModule } from '../orders/order-flow/order-flow.module';
import { OrderHistoryModule } from '../orders/order-history/order-history.module';
import { KitchenFireModule } from '../kitchen-fire/kitchen-fire.module'; // QUI-1366: avisar a la barra al cerrar la atención (sin ciclo: KitchenFireModule no importa este módulo)
import { ShippingModule } from '../shipping/shipping.module'; // ShippingTaxService: impuesto del alquiler de estación
import { TemplateFlowsModule } from '../template-flows/template-flows.module'; // QUI-1196: plantilla del enlace de acceso

@Module({
  imports: [ResponseModule, NotificationsModule, SettingsModule, ServiceAllocationModule, ServiceSessionAccessModule, EmailModule, DataCollectionModule, InventoryModule, ShippingModule, ServiceDepositsModule, OrderFlowModule, OrderHistoryModule, TemplateFlowsModule, KitchenFireModule],
  controllers: [ServiceSessionsController],
  providers: [ServiceSessionsService, ServiceIndustryGuard, ServiceSessionOrderCancelledListener],
  exports: [ServiceSessionsService],
})
export class ServiceSessionsModule {}
