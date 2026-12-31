import { Module, OnModuleInit } from '@nestjs/common';
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import { createDispatchTools } from '../../../ai-engine/tools/domains/dispatch.tools';
import { DispatchNotesModule } from '../dispatch-notes/dispatch-notes.module';
import { DispatchNotesService } from '../dispatch-notes/dispatch-notes.service';
import { DispatchRoutesService } from './dispatch-routes.service';
import { DispatchRoutesController } from './dispatch-routes.controller';
import { VehiclesService } from './vehicles.service';
import { VehiclesController } from './vehicles.controller';
import { RouteFlowService } from './route-flow/route-flow.service';
import { RouteFlowController } from './route-flow/route-flow.controller';
import { RouteEffectsJob } from './route-flow/route-effects.job';
import { CashSettlementService } from './route-flow/cash-settlement.service';
import { PdfExportService } from './route-flow/pdf-export.service';
import { RouteSheetScannerService } from './route-flow/route-sheet-scanner.service';
import { RouteTrackingService } from './tracking/route-tracking.service';
import { RouteTrackingSseService } from './tracking/route-tracking-sse.service';
import { RouteTrackingController } from './tracking/route-tracking.controller';
import { RouteNumberGenerator } from './utils/route-number-generator';
import { ResponseModule } from '@common/responses/response.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { CashRegistersModule } from '../cash-registers/cash-registers.module';
import { S3Module } from '@common/services/s3.module';
import { AiIngestModule } from '@common/ai-ingest/ai-ingest.module';
import { GeocodingModule } from '../../ecommerce/geocoding/geocoding.module';
import { InvoicingModule } from '../invoicing/invoicing.module';
import { UndeliveredReturnsController } from './undelivered-returns/undelivered-returns.controller';
import { UndeliveredReturnsService } from './undelivered-returns/undelivered-returns.service';
import { OrderFlowModule } from '../orders/order-flow/order-flow.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { ReminderSourceRegistry } from '../notifications/reminders/reminder-source.registry';
import { DispatchRouteReminderSource } from './reminders/dispatch-route-reminders.source';
import { DispatchRouteRemindersJob } from './reminders/dispatch-route-reminders.job';
import { createVehicleListTools } from '../../../ai-engine/tools/domains/store-lists-read.tools';
import { VendixPrintModule } from '../vendix-print/vendix-print.module';
import { DispatchTicketQueueService } from '../vendix-print/services/dispatch-ticket-queue.service';
import { StoreModuleGateService } from '../../../common/access/store-module-gate.service';

@Module({
  imports: [
    ResponseModule,
    PrismaModule,
    CashRegistersModule,
    S3Module,
    // ia-cargas F5a: the route-sheet scan reads PDFs and photos by pages.
    AiIngestModule,
    // Provides GeocodingService.forward() for resolving stop coordinates on
    // the route map (fallback when no lat/lng is stored on the address).
    GeocodingModule,
    // QUI-498: provides OrderFlowService so RouteFlowService reconciles the
    // linked COD order state post-commit via the single reconciler
    // (reconcileOrderFromDispatch) instead of writing orders.state directly.
    // OrderFlowModule does NOT import DispatchRoutesModule → acyclic.
    OrderFlowModule,
    // D-5 manage_dispatch_notes: DispatchNotesModule no importa (ni
    // transitivamente) DispatchRoutesModule → acíclico.
    DispatchNotesModule,
    // QUI-1124: recordatorio de rutas pendientes de cierre por el motor de
    // recordatorios. NotificationsModule no importa DispatchRoutesModule.
    NotificationsModule,
    // QUI-1383: CreditNotesService. InvoicingModule no importa (ni
    // transitivamente) DispatchRoutesModule → acíclico.
    InvoicingModule,
    // El asistente de IA confirma remisiones: el servidor manda su tiquete.
    // VendixPrintModule no importa (ni transitivamente) DispatchRoutesModule → acíclico.
    VendixPrintModule,
  ],
  controllers: [
    DispatchRoutesController,
    VehiclesController,
    RouteFlowController,
    RouteTrackingController,
    UndeliveredReturnsController,
  ],
  providers: [
    DispatchRoutesService,
    VehiclesService,
    RouteFlowService,
    CashSettlementService,
    PdfExportService,
    RouteSheetScannerService,
    RouteNumberGenerator,
    RouteTrackingService,
    RouteTrackingSseService,
    UndeliveredReturnsService,
    DispatchRouteReminderSource,
    // Cron: solo corre en el worker (la API desmonta los @Cron en main.ts).
    DispatchRouteRemindersJob,
    // QUI-1376: finishes what a restart left pending after a settle or a close.
    RouteEffectsJob,
  ],
  exports: [
    DispatchRoutesService,
    VehiclesService,
    RouteFlowService,
    RouteTrackingService,
  ],
})
export class DispatchRoutesModule implements OnModuleInit {
  constructor(
    private readonly toolRegistry: AIToolRegistry,
    private readonly dispatchRoutesService: DispatchRoutesService,
    private readonly routeFlowService: RouteFlowService,
    private readonly dispatchNotesService: DispatchNotesService,
    private readonly vehiclesService: VehiclesService,
    private readonly reminderSources: ReminderSourceRegistry,
    private readonly dispatchRouteReminderSource: DispatchRouteReminderSource,
    private readonly storeModuleGate: StoreModuleGateService,
    private readonly dispatchTickets: DispatchTicketQueueService,
  ) {}

  /**
   * D-1..D-7: registro descentralizado en el módulo dueño, no en
   * `AIEngineModule` (ciclo DI). `AIToolRegistry` viene del módulo global.
   */
  onModuleInit(): void {
    this.reminderSources.register(this.dispatchRouteReminderSource);
    this.toolRegistry.registerMany(
      createDispatchTools({
        dispatchRoutesService: this.dispatchRoutesService,
        routeFlowService: this.routeFlowService,
        dispatchNotesService: this.dispatchNotesService,
        vehiclesService: this.vehiclesService,
        dispatchTickets: this.dispatchTickets,
      }),
    );
    this.toolRegistry.registerMany(
      createVehicleListTools({
        vehiclesService: this.vehiclesService,
        moduleGate: this.storeModuleGate,
      }),
    );
  }
}
