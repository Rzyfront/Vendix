import { Module } from '@nestjs/common';
import { ResponseModule } from '@common/responses/response.module';
import { ApiKeyFailureLimiter } from '../integrations/api-keys/api-key-failure-limiter';
import { NotificationsModule } from '../notifications/notifications.module';
import { PrintFormatsModule } from '../print-formats/print-formats.module';
import { PrintAgentController, PrintAgentPairingController } from './print-agent.controller';
import { PrintAgentGuard } from './print-agent.guard';
import { PrintJobsMaintenanceJob } from './print-jobs-maintenance.job';
import { PrintAgentHubService } from './services/print-agent-hub.service';
import { PrintAgentJobsService } from './services/print-agent-jobs.service';
import { PrintAgentsService } from './services/print-agents.service';
import { PrintDestinationsService } from './services/print-destinations.service';
import { PrintJobsService } from './services/print-jobs.service';
import { PrintRoutesService } from './services/print-routes.service';
import { VendixPrintController } from './vendix-print.controller';

/**
 * Vendix Print: impresión directa por área y caja con la app de Windows
 * (`apps/print`). Sin equipos vinculados ni reglas no hace nada: todo se
 * imprime como siempre. Contrato con la app: `apps/backend/docs/vendix-print.md`.
 */
@Module({
  imports: [ResponseModule, NotificationsModule, PrintFormatsModule],
  controllers: [VendixPrintController, PrintAgentPairingController, PrintAgentController],
  providers: [
    PrintAgentHubService,
    PrintAgentsService,
    PrintRoutesService,
    PrintDestinationsService,
    PrintJobsService,
    PrintAgentJobsService,
    PrintJobsMaintenanceJob,
    PrintAgentGuard,
    // Instancia propia: los fallos de la app no cuentan para las API keys.
    ApiKeyFailureLimiter,
  ],
  exports: [PrintJobsService],
})
export class VendixPrintModule {}
