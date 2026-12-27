import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Put,
  Query,
  Sse,
  UseGuards,
} from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { ResponseService } from '@common/responses/response.service';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import {
  CreateLocalPrintJobDto,
  CreatePrintJobDto,
  ListPrintJobsQueryDto,
  PrintTestDto,
  RetryPrintJobDto,
  TakePrintJobDto,
  SavePrintRouteDto,
  UpdatePrintAgentDto,
  UpdatePrintPrinterDto,
} from './dto/vendix-print.dto';
import { PrintAgentHubService } from './services/print-agent-hub.service';
import { PrintAgentsService } from './services/print-agents.service';
import { PrintJobsService } from './services/print-jobs.service';
import { PrintRoutesService } from './services/print-routes.service';
import { canPrintPosDocuments, needsPosAccess } from './utils/print-access.util';
import { VENDIX_PRINT_PERMISSIONS } from './vendix-print.constants';

/**
 * Configuración → Plantillas → Impresoras. Configurar pide `manage`; enviar a
 * imprimir y resolver una falla pide `print` y, para tickets y facturas, también un permiso
 * que hoy permita abrirlos (`print-access.util.ts`).
 */
@Controller('store/vendix-print')
@UseGuards(PermissionsGuard)
export class VendixPrintController {
  constructor(
    private readonly agents: PrintAgentsService,
    private readonly routes: PrintRoutesService,
    private readonly jobs: PrintJobsService,
    private readonly hub: PrintAgentHubService,
    private readonly responseService: ResponseService,
  ) {}

  // ------------------------------------------------------------- configuración

  @Post('pairing-codes')
  @Permissions(VENDIX_PRINT_PERMISSIONS.MANAGE)
  async createPairingCode() {
    return this.responseService.success(await this.agents.createPairingCode());
  }

  @Get('agents')
  @Permissions(VENDIX_PRINT_PERMISSIONS.READ)
  async listAgents() {
    return this.responseService.success(await this.agents.listAgents());
  }

  @Patch('agents/:id')
  @Permissions(VENDIX_PRINT_PERMISSIONS.MANAGE)
  async renameAgent(@Param('id', ParseIntPipe) id: number, @Body() dto: UpdatePrintAgentDto) {
    return this.responseService.updated(
      await this.agents.renameAgent(id, dto.name),
      'Equipo actualizado',
    );
  }

  @Delete('agents/:id')
  @Permissions(VENDIX_PRINT_PERMISSIONS.MANAGE)
  async revokeAgent(@Param('id', ParseIntPipe) id: number) {
    return this.responseService.success(await this.agents.revokeAgent(id), 'Equipo desvinculado');
  }

  @Patch('printers/:id')
  @Permissions(VENDIX_PRINT_PERMISSIONS.MANAGE)
  async updatePrinter(@Param('id', ParseIntPipe) id: number, @Body() dto: UpdatePrintPrinterDto) {
    return this.responseService.updated(
      await this.agents.updatePrinter(id, dto),
      'Impresora actualizada',
    );
  }

  @Post('printers/:id/test')
  @Permissions(VENDIX_PRINT_PERMISSIONS.MANAGE)
  async printTest(@Param('id', ParseIntPipe) id: number, @Body() dto: PrintTestDto) {
    return this.responseService.success(
      await this.jobs.printTest(id, dto.request_id),
      'Prueba enviada a la impresora',
    );
  }

  @Get('routes')
  @Permissions(VENDIX_PRINT_PERMISSIONS.READ)
  async listRoutes() {
    return this.responseService.success(await this.routes.list());
  }

  @Get('routes/scopes')
  @Permissions(VENDIX_PRINT_PERMISSIONS.READ)
  async listRouteScopes() {
    return this.responseService.success(await this.routes.scopes());
  }

  @Put('routes')
  @Permissions(VENDIX_PRINT_PERMISSIONS.MANAGE)
  async saveRoute(@Body() dto: SavePrintRouteDto) {
    const route = await this.routes.save(dto);
    this.announceRoutes(dto.printer_id);
    return this.responseService.updated(route, 'Regla guardada');
  }

  @Delete('routes/:id')
  @Permissions(VENDIX_PRINT_PERMISSIONS.MANAGE)
  async removeRoute(@Param('id', ParseIntPipe) id: number) {
    const removed = await this.routes.remove(id);
    this.announceRoutes(id);
    return this.responseService.success(removed, 'Regla eliminada');
  }

  /** Los demás equipos de la tienda dejan de usar las reglas viejas al instante. */
  private announceRoutes(id: number): void {
    const storeId = RequestContextService.getStoreId();
    if (storeId) this.hub.notifyPanel(storeId, { type: 'print_agent.updated', data: { id } });
  }

  // --------------------------------------------------------------- impresiones

  @Get('summary')
  @Permissions(VENDIX_PRINT_PERMISSIONS.PRINT)
  async summary() {
    return this.responseService.success(await this.jobs.summary());
  }

  /**
   * Avisos en vivo de impresiones y equipos. Sin `@Query()`: EventSource se
   * autentica con un pase de un solo uso (`?stream_ticket=`) y el validador global
   * rechazaría ese parámetro.
   */
  @Sse('stream')
  @Permissions(VENDIX_PRINT_PERMISSIONS.PRINT)
  stream() {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    // Se lee aquí: cuando llega un aviso ya no hay contexto de la petición.
    const seesPos = canPrintPosDocuments();
    return this.hub.panelStream(
      storeId,
      (event) =>
        event.type !== 'print_job.updated' || seesPos || !needsPosAccess(event.data.format_type),
    );
  }

  @Get('jobs')
  @Permissions(VENDIX_PRINT_PERMISSIONS.PRINT)
  async listJobs(@Query() query: ListPrintJobsQueryDto) {
    const { data, total, page, limit } = await this.jobs.list(query);
    return this.responseService.paginated(data, total, page, limit);
  }

  @Post('jobs')
  @HttpCode(200)
  @Permissions(VENDIX_PRINT_PERMISSIONS.PRINT)
  async createJob(@Body() dto: CreatePrintJobDto) {
    return this.responseService.success(await this.jobs.enqueue(dto));
  }

  /** Hojas que arma la pantalla: pre-cuenta del carrito, cuenta dividida, plan separé… */
  @Post('documents')
  @HttpCode(200)
  @Permissions(VENDIX_PRINT_PERMISSIONS.PRINT)
  async createLocalJob(@Body() dto: CreateLocalPrintJobDto) {
    return this.responseService.success(await this.jobs.enqueueLocal(dto));
  }

  /** «Imprimir desde el navegador»: la saca de la cola y devuelve la hoja. */
  @Post('jobs/:id/browser')
  @HttpCode(200)
  @Permissions(VENDIX_PRINT_PERMISSIONS.PRINT)
  async printInBrowser(@Param('id', ParseIntPipe) id: number, @Body() dto: TakePrintJobDto) {
    return this.responseService.success(await this.jobs.takeForBrowser(id, dto.request_id));
  }

  @Post('jobs/:id/retry')
  @HttpCode(200)
  @Permissions(VENDIX_PRINT_PERMISSIONS.PRINT)
  async retryJob(@Param('id', ParseIntPipe) id: number, @Body() dto: RetryPrintJobDto) {
    return this.responseService.success(
      await this.jobs.retry(id, dto.printer_id),
      'Enviado de nuevo a la impresora',
    );
  }

  @Post('jobs/:id/cancel')
  @HttpCode(200)
  @Permissions(VENDIX_PRINT_PERMISSIONS.PRINT)
  async cancelJob(@Param('id', ParseIntPipe) id: number) {
    return this.responseService.success(await this.jobs.cancel(id), 'Impresión descartada');
  }

  @Post('jobs/:id/confirm-printed')
  @HttpCode(200)
  @Permissions(VENDIX_PRINT_PERMISSIONS.PRINT)
  async confirmPrinted(@Param('id', ParseIntPipe) id: number) {
    return this.responseService.success(await this.jobs.confirmPrinted(id), 'Impresión confirmada');
  }
}
