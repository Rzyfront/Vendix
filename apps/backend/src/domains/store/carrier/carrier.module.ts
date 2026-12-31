import { Module } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { DispatchNotesModule } from '../dispatch-notes/dispatch-notes.module';
import { DispatchRoutesModule } from '../dispatch-routes/dispatch-routes.module';
import { PrintFormatsModule } from '../print-formats/print-formats.module';
import { VendixPrintModule } from '../vendix-print/vendix-print.module';
import { RouteNumberGenerator } from '../dispatch-routes/utils/route-number-generator';
import { CarrierDeliveryController } from './carrier-delivery.controller';
import { CarrierDeliveryService } from './carrier-delivery.service';
import { CarrierPoolSseService } from './carrier-pool-sse.service';
import { CarrierPoolSseListener } from './carrier-pool-sse.listener';

/**
 * Carrier namespace module (Repartos Fase B6).
 *
 * Reuso, no duplicación:
 *  - `DispatchNotesModule` → `DispatchNotesService.createFromOrder` (remisión +
 *    parada) para el claim.
 *  - `DispatchRoutesModule` → deja disponible `RouteFlowService` para la Fase B7
 *    (dispatch/start/settle/release/close) sin volver a tocar este módulo.
 *
 * `RouteNumberGenerator` se provee localmente (stateless, sólo depende de
 * StorePrismaService) para generar `route_number` al crear la ruta carrier.
 */
@Module({
  imports: [
    ResponseModule,
    PrismaModule,
    DispatchNotesModule,
    DispatchRoutesModule,
    PrintFormatsModule,
    VendixPrintModule,
  ],
  controllers: [CarrierDeliveryController],
  providers: [
    CarrierDeliveryService,
    RouteNumberGenerator,
    CarrierPoolSseService,
    CarrierPoolSseListener,
  ],
  exports: [CarrierDeliveryService],
})
export class CarrierModule {}
