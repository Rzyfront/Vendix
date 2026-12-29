import { Module } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { FulfillmentAvailabilityService } from './fulfillment-availability.service';
import { FulfillmentExceptionsService } from './fulfillment-exceptions.service';
import { FulfillmentExceptionsController } from './fulfillment-exceptions.controller';
import { ScheduledOrdersService } from './scheduled-orders.service';
import { ScheduledOrdersController } from './scheduled-orders.controller';
import { ScheduledOrderCancelledListener } from './listeners/order-cancelled.listener';
import { EcommerceScheduledOrdersController } from './ecommerce-scheduled-orders.controller';
import { ScheduledOrderProductionService } from './scheduled-order-production.service';
import { InventoryModule } from '../inventory/inventory.module';
import { RecipesModule } from '../recipes/recipes.module';
import { KitchenFireModule } from '../kitchen-fire/kitchen-fire.module';
import { EmailModule } from '../../../email/email.module';
import { ScheduledOrderRemindersJob } from './jobs/scheduled-order-reminders.job';
import { ScheduledOrderReminderEmailListener } from './listeners/reminder-email.listener';
import { OrderHistoryModule } from '../orders/order-history/order-history.module';
import { TemplateFlowsModule } from '../template-flows/template-flows.module';

/**
 * Pedidos programados (venta por encargo): agenda de cumplimiento,
 * agendamiento de órdenes, producción y recordatorios. Todo inerte mientras
 * `store_settings.scheduled_orders.enabled` siga en false.
 */
@Module({
  // Inventario y recetas para el consumo al iniciar producción (S4). Sin
  // ciclo: ninguno de los dos importa pagos, checkout ni este módulo.
  // EmailModule: recordatorio al cliente por email (S5).
  // TemplateFlowsModule (QUI-1131): the reminder can send a store template.
  imports: [ResponseModule, PrismaModule, InventoryModule, RecipesModule, KitchenFireModule, EmailModule, OrderHistoryModule, TemplateFlowsModule],
  // Orden importa: las rutas fijas (availability, exceptions, agenda) antes de `:id`.
  controllers: [
    FulfillmentExceptionsController,
    ScheduledOrdersController,
    EcommerceScheduledOrdersController,
  ],
  providers: [
    FulfillmentAvailabilityService,
    FulfillmentExceptionsService,
    ScheduledOrdersService,
    ScheduledOrderCancelledListener,
    ScheduledOrderProductionService,
    ScheduledOrderRemindersJob,
    ScheduledOrderReminderEmailListener,
  ],
  // QUI-1484: el envío solo a cocina al empezar la franja usa el mismo de la agenda.
  exports: [
    FulfillmentAvailabilityService,
    ScheduledOrdersService,
    ScheduledOrderProductionService,
  ],
})
export class ScheduledOrdersModule {}
