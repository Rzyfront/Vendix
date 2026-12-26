import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Req,
  Sse,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ResponseService } from '@common/responses/response.service';
import { Public } from '@common/decorators/public.decorator';
import {
  ClaimPrintJobsDto,
  PairPrintAgentDto,
  PrintAgentHeartbeatDto,
  PrintJobResultDto,
  StartPrintJobDto,
  SyncPrintersDto,
} from './dto/print-agent.dto';
import { PrintAgentGuard, PrintAgentRequest } from './print-agent.guard';
import { PrintAgentHubService } from './services/print-agent-hub.service';
import { PrintAgentJobsService } from './services/print-agent-jobs.service';
import { PrintAgentsService } from './services/print-agents.service';

/** Canje del código. Es la única ruta de la app que no lleva token. */
@Controller('print-agent/v1')
@Public()
export class PrintAgentPairingController {
  constructor(
    private readonly agents: PrintAgentsService,
    private readonly responseService: ResponseService,
  ) {}

  @Post('pair')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async pair(@Body() dto: PairPrintAgentDto) {
    return this.responseService.success(await this.agents.pair(dto), 'Equipo vinculado');
  }
}

/**
 * Rutas que usa la app Vendix Print. `v1` se mantiene aunque cambie el panel:
 * no todos los equipos actualizan el mismo día.
 */
@Controller('print-agent/v1')
@Public()
@UseGuards(PrintAgentGuard)
export class PrintAgentController {
  constructor(
    private readonly agents: PrintAgentsService,
    private readonly jobs: PrintAgentJobsService,
    private readonly hub: PrintAgentHubService,
    private readonly responseService: ResponseService,
  ) {}

  @Sse('stream')
  stream(@Req() req: PrintAgentRequest) {
    return this.hub.stream(req.printAgent!.id);
  }

  @Post('heartbeat')
  @HttpCode(200)
  async heartbeat(@Req() req: PrintAgentRequest, @Body() dto: PrintAgentHeartbeatDto) {
    return this.responseService.success(await this.agents.heartbeat(req.printAgent!.id, dto));
  }

  @Get('printers')
  async printers(@Req() req: PrintAgentRequest) {
    return this.responseService.success(await this.agents.agentPrinters(req.printAgent!.id));
  }

  @Put('printers')
  async syncPrinters(@Req() req: PrintAgentRequest, @Body() dto: SyncPrintersDto) {
    return this.responseService.success(await this.agents.syncPrinters(req.printAgent!.id, dto));
  }

  @Post('jobs/claim')
  @HttpCode(200)
  async claim(@Req() req: PrintAgentRequest, @Body() dto: ClaimPrintJobsDto) {
    return this.responseService.success(await this.jobs.claim(req.printAgent!.id, dto.limit));
  }

  @Post('jobs/:id/start')
  @HttpCode(200)
  async start(
    @Req() req: PrintAgentRequest,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: StartPrintJobDto,
  ) {
    return this.responseService.success(
      await this.jobs.start(req.printAgent!.id, id, dto.claim_id),
    );
  }

  @Post('jobs/:id/result')
  @HttpCode(200)
  async result(
    @Req() req: PrintAgentRequest,
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: PrintJobResultDto,
  ) {
    return this.responseService.success(await this.jobs.result(req.printAgent!.id, id, dto));
  }
}
