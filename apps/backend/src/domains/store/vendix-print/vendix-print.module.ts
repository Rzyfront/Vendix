import { Module } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { SseBusModule } from '../../../common/sse-bus/sse-bus.module';
import { ApiKeyFailureLimiter } from '../integrations/api-keys/api-key-failure-limiter';
import { PrintFormatsModule } from '../print-formats/print-formats.module';
import { PrintAgentController, PrintAgentPairingController } from './print-agent.controller';
import { PrintAgentGuard } from './print-agent.guard';
import { PrintJobsMaintenanceJob } from './print-jobs-maintenance.job';
import { DispatchTicketQueueService } from './services/dispatch-ticket-queue.service';
import { PrintAgentHubService } from './services/print-agent-hub.service';
import { PrintAgentJobsService } from './services/print-agent-jobs.service';
import { PrintAgentsService } from './services/print-agents.service';
import { PrintDestinationsService } from './services/print-destinations.service';
import { PrintJobsService } from './services/print-jobs.service';
import { PrintRoutesService } from './services/print-routes.service';
import { VendixPrintController } from './vendix-print.controller';

/**
 * Vendix Print: qué imprime cada equipo de la tienda, con la app de Windows
 * (`apps/print`) o con Vendix abierto en su navegador. Sin equipos vinculados ni reglas no hace nada: todo se
 * imprime como siempre. Contrato con la app: `apps/print/SERVIDOR.md`.
 */
@Module({
  imports: [ResponseModule, PrintFormatsModule, SseBusModule],
  controllers: [VendixPrintController, PrintAgentPairingController, PrintAgentController],
  providers: [
    PrintAgentHubService,
    PrintAgentsService,
    PrintRoutesService,
    PrintDestinationsService,
    PrintJobsService,
    DispatchTicketQueueService,
    PrintAgentJobsService,
    PrintJobsMaintenanceJob,
    PrintAgentGuard,
    // Instancia propia: los fallos de la app no cuentan para las API keys.
    ApiKeyFailureLimiter,
  ],
  exports: [
    PrintJobsService,
    DispatchTicketQueueService,
    PrintDestinationsService,
    PrintAgentHubService,
    PrintAgentsService,
    PrintRoutesService,
  ],
})
export class VendixPrintModule {}
