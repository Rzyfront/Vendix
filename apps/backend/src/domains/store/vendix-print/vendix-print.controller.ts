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
import { EventEmitter2 } from '@nestjs/event-emitter';
import { ResponseService } from '@common/responses/response.service';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import {
  BrowserAgentKeyDto,
  BrowserAgentQueryDto,
  BrowserPrintJobResultDto,
  CreateLocalPrintJobDto,
  CreatePrintJobDto,
  ListPrintJobsQueryDto,
  PrintCoverageDto,
  PrintTestDto,
  RegisterBrowserAgentDto,
  ReleasePrintRouteDto,
  RetryPrintJobDto,
  TakePrintJobDto,
  SavePrintRouteDto,
  StartBrowserPrintJobDto,
  UpdatePrintAgentDto,
  UpdatePrintPrinterDto,
} from './dto/vendix-print.dto';
import { PrintAgentHubService } from './services/print-agent-hub.service';
import { PrintAgentJobsService } from './services/print-agent-jobs.service';
import { PrintAgentsService } from './services/print-agents.service';
import { PrintDestinationsService } from './services/print-destinations.service';
import { PrintJobsService } from './services/print-jobs.service';
import { PrintRoutesService } from './services/print-routes.service';
import { printAccess, visibleJobs } from './utils/print-access.util';
import { PRINT_CHOICES_EVENT, VENDIX_PRINT_PERMISSIONS } from './vendix-print.constants';

/**
 * Configuración → Plantillas → Impresoras. Configurar pide `manage`; enviar a
 * imprimir y resolver una falla pide `print` y, salvo en comandas, también un permiso
 * que hoy permita abrir ese documento (`print-access.util.ts`).
 */
@Controller('store/vendix-print')
@UseGuards(PermissionsGuard)
export class VendixPrintController {
  constructor(
    private readonly agents: PrintAgentsService,
    private readonly routes: PrintRoutesService,
    private readonly jobs: PrintJobsService,
    private readonly agentJobs: PrintAgentJobsService,
    private readonly destinations: PrintDestinationsService,
    private readonly hub: PrintAgentHubService,
    private readonly responseService: ResponseService,
    private readonly events: EventEmitter2,
  ) {}

  // ------------------------------------------------------------- configuración

  @Post('pairing-codes')
  @Permissions(VENDIX_PRINT_PERMISSIONS.MANAGE)
  async createPairingCode() {
    return this.responseService.success(await this.agents.createPairingCode());
  }

  @Get('agents')
  @Permissions(VENDIX_PRINT_PERMISSIONS.READ)
  async listAgents(@Query() query: BrowserAgentQueryDto) {
    return this.responseService.success(await this.agents.listAgents(query.device_key));
  }

  @Patch('agents/:id')
  @Permissions(VENDIX_PRINT_PERMISSIONS.MANAGE)
  async updateAgent(@Param('id', ParseIntPipe) id: number, @Body() dto: UpdatePrintAgentDto) {
    const agent = await this.agents.updateAgent(id, dto);
    this.announceChange(id);
    return this.responseService.updated(agent, 'Equipo actualizado');
  }

  /** «Qué imprime aquí»: todo, solo lo que elija o nada. */
  @Put('agents/:id/coverage')
  @Permissions(VENDIX_PRINT_PERMISSIONS.MANAGE)
  async setCoverage(@Param('id', ParseIntPipe) id: number, @Body() dto: PrintCoverageDto) {
    const agent = await this.agents.setCoverage(id, dto);
    this.announceChange(id);
    return this.responseService.updated(agent, 'Equipo actualizado');
  }

  @Delete('agents/:id')
  @Permissions(VENDIX_PRINT_PERMISSIONS.MANAGE)
  async revokeAgent(@Param('id', ParseIntPipe) id: number) {
    const revoked = await this.agents.revokeAgent(id);
    this.announceChange(id);
    return this.responseService.success(revoked, 'Equipo desvinculado');
  }

  @Patch('printers/:id')
  @Permissions(VENDIX_PRINT_PERMISSIONS.MANAGE)
  async updatePrinter(@Param('id', ParseIntPipe) id: number, @Body() dto: UpdatePrintPrinterDto) {
    const printer = await this.agents.updatePrinter(id, dto);
    this.announceChange(id);
    return this.responseService.updated(printer, 'Impresora actualizada');
  }

  @Post('printers/:id/test')
  @Permissions(VENDIX_PRINT_PERMISSIONS.MANAGE)
  async printTest(@Param('id', ParseIntPipe) id: number, @Body() dto: PrintTestDto) {
    return this.responseService.success(
      await this.jobs.printTest(id, dto.request_id, dto.label),
      'Prueba enviada a la impresora',
    );
  }

  /** «Qué sale y dónde», con el mismo código que decide al imprimir. */
  @Get('overview')
  @Permissions(VENDIX_PRINT_PERMISSIONS.READ)
  async overview() {
    return this.responseService.success(await this.destinations.overview());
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
    this.announceChange(dto.printer_id);
    return this.responseService.updated(route, 'Regla guardada');
  }

  @Delete('routes/:id')
  @Permissions(VENDIX_PRINT_PERMISSIONS.MANAGE)
  async removeRoute(@Param('id', ParseIntPipe) id: number) {
    const removed = await this.routes.remove(id);
    this.announceChange(id);
    return this.responseService.success(removed, 'Regla eliminada');
  }

  /** Esa impresora deja de imprimir ese documento; las demás de la regla siguen. */
  @Post('routes/release')
  @HttpCode(200)
  @Permissions(VENDIX_PRINT_PERMISSIONS.MANAGE)
  async releaseRoute(@Body() dto: ReleasePrintRouteDto) {
    const released = await this.routes.release(dto);
    this.announceChange(dto.printer_id);
    return this.responseService.success(released, 'Regla guardada');
  }

  /** Las pantallas abiertas de la tienda dejan de usar lo viejo al instante. */
  private announceChange(id: number): void {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) return;
    this.hub.notifyPanel(storeId, { type: 'print_agent.updated', data: { id } });
    this.events.emit(PRINT_CHOICES_EVENT, { store_id: storeId });
  }

  // ---------------------------------------------------- equipo con navegador

  /** «Usar este equipo»: este navegador pasa a ser un equipo que imprime. */
  @Post('browser-agents')
  @Permissions(VENDIX_PRINT_PERMISSIONS.MANAGE)
  async registerBrowser(@Body() dto: RegisterBrowserAgentDto) {
    const agent = await this.agents.registerBrowser(dto.device_key, dto.name);
    this.announceChange(agent.id);
    return this.responseService.success(agent, 'Este equipo ya puede imprimir');
  }

  /**
   * Lo que le toca imprimir a este navegador, de a una hoja. El equipo no da acceso a
   * nada: solo entrega lo que la persona con sesión abierta puede imprimir.
   */
  @Post('browser-agents/claim')
  @HttpCode(200)
  @Permissions(VENDIX_PRINT_PERMISSIONS.PRINT)
  async claimInBrowser(@Body() dto: BrowserAgentKeyDto) {
    const agent = await this.agents.seenBrowser(dto.device_key);
    return this.responseService.success({
      is_agent: agent !== null,
      jobs: agent ? await this.agentJobs.claim(agent.id, 1, visibleJobs()) : [],
    });
  }

  @Post('browser-agents/jobs/:id/start')
  @HttpCode(200)
  @Permissions(VENDIX_PRINT_PERMISSIONS.PRINT)
  async startInBrowser(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: StartBrowserPrintJobDto,
  ) {
    const agent = await this.browserAgent(dto.device_key);
    return this.responseService.success(await this.agentJobs.start(agent.id, id, dto.claim_id));
  }

  @Post('browser-agents/jobs/:id/result')
  @HttpCode(200)
  @Permissions(VENDIX_PRINT_PERMISSIONS.PRINT)
  async resultInBrowser(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: BrowserPrintJobResultDto,
  ) {
    const agent = await this.browserAgent(dto.device_key);
    return this.responseService.success(await this.agentJobs.result(agent.id, id, dto));
  }

  private async browserAgent(deviceKey: string): Promise<{ id: number }> {
    const agent = await this.agents.seenBrowser(deviceKey);
    if (!agent) throw new VendixHttpException(ErrorCodes.VENDIX_PRINT_AGENT_NOT_FOUND_001);
    return agent;
  }

  // --------------------------------------------------------------- impresiones

  @Get('summary')
  @Permissions(VENDIX_PRINT_PERMISSIONS.PRINT)
  async summary(@Query() query: BrowserAgentQueryDto) {
    return this.responseService.success(await this.jobs.summary(query.device_key));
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
    const { allows } = printAccess();
    return this.hub.panelStream(
      storeId,
      (event) =>
        event.type !== 'print_job.updated' || allows(event.data.format_type),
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
