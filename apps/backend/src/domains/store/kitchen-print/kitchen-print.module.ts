import { Module } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { KitchenFireModule } from '../kitchen-fire/kitchen-fire.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { ScheduledOrdersModule } from '../scheduled-orders/scheduled-orders.module';
import { VendixPrintModule } from '../vendix-print/vendix-print.module';
import { KitchenAutoFireService } from './kitchen-auto-fire.service';
import { KitchenPrintController } from './kitchen-print.controller';
import { KitchenPrintJob } from './kitchen-print.job';
import { KitchenPrintListener } from './kitchen-print.listener';
import { KitchenPrintService } from './kitchen-print.service';

/**
 * QUI-1484 — «Enviar a cocina al pedir»: envía solo a cocina e imprime la comanda
 * donde está la impresora. Nadie lo importa: los demás módulos le hablan por
 * eventos (`kitchen-fire/kitchen-auto-fire.util.ts`). Apagado, no hace nada.
 */
@Module({
  imports: [
    ResponseModule,
    PrismaModule,
    VendixPrintModule,
    KitchenFireModule,
    NotificationsModule,
    ScheduledOrdersModule,
  ],
  controllers: [KitchenPrintController],
  providers: [KitchenPrintService, KitchenAutoFireService, KitchenPrintListener, KitchenPrintJob],
})
export class KitchenPrintModule {}
