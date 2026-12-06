import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Query,
  Request,
  HttpCode,
  HttpStatus,
  UseGuards,
  Sse,
  MessageEvent,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { SessionsService } from './sessions.service';
import { MovementsService } from '../movements/movements.service';
import { ResponseService } from '../../../../common/responses/response.service';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { OpenSessionDto } from '../dto/open-session.dto';
import { CloseSessionDto } from '../dto/close-session.dto';
import { CreateMovementDto } from '../dto/create-movement.dto';
import { QuerySessionDto } from '../dto/query-session.dto';

@Controller('store/cash-registers/sessions')
@UseGuards(PermissionsGuard)
export class SessionsController {
  constructor(
    private readonly sessions_service: SessionsService,
    private readonly movements_service: MovementsService,
    private readonly response_service: ResponseService,
  ) {}

  // --- Static routes FIRST ---

  @Get('active')
  @Permissions('store:cash_registers:read')
  async getActiveSession(@Request() req: any) {
    const session = await this.sessions_service.getActiveSession(req.user.id);
    return this.response_service.success(session);
  }

  @Post('open')
  @Permissions('store:cash_registers:open_session')
  @HttpCode(HttpStatus.CREATED)
  async openSession(@Body() dto: OpenSessionDto) {
    const session = await this.sessions_service.openSession(dto);
    return this.response_service.success(
      session,
      'Session opened successfully',
    );
  }

  @Get()
  @Permissions('store:cash_registers:read')
  async findAll(@Query() query: QuerySessionDto) {
    const result = await this.sessions_service.findAll(query);
    return this.response_service.paginated(
      result.data,
      result.meta.total,
      result.meta.page,
      result.meta.limit,
    );
  }

  // --- SSE routes ---

  @Sse(':id/ai-summary')
  @Permissions('store:cash_registers:read')
  streamAISummary(@Param('id') id: string): Observable<MessageEvent> {
    return this.sessions_service.streamClosingSummary(+id);
  }

  // --- Parameter routes AFTER ---

  @Get(':id')
  @Permissions('store:cash_registers:read')
  async findOne(@Param('id') id: string) {
    const session = await this.sessions_service.findOne(+id);
    // QUI-1171 — caja abierta con cierre ciego: solo movimientos manuales.
    const movements = await this.sessions_service.visibleMovements(
      session.status,
      session.movements,
    );
    return this.response_service.success({ ...session, movements });
  }

  @Get(':id/report')
  @Permissions('store:cash_registers:reports')
  async getReport(@Param('id') id: string) {
    const report = await this.sessions_service.getSessionReport(+id);
    return this.response_service.success(report);
  }

  @Get(':id/cash-summary')
  @Permissions('store:cash_registers:read')
  async getCashSummary(@Param('id') id: string) {
    // QUI-1171 — con «Cierre de caja ciego» el esperado no viaja al navegador.
    await this.sessions_service.assertCashSummaryAvailable();
    const summary = await this.sessions_service.getCashSummary(+id);
    return this.response_service.success(summary);
  }

  @Get(':id/close-report')
  @Permissions('store:cash_registers:read')
  async getCloseReport(@Param('id') id: string) {
    const report = await this.sessions_service.getCloseReport(+id);
    return this.response_service.success(report);
  }

  @Get(':id/pending-orders')
  @Permissions('store:cash_registers:read')
  async getPendingOrders(
    @Param('id') id: string,
    @Query() query: QuerySessionDto,
  ) {
    const result = await this.sessions_service.getPendingOrders(+id, query);
    return this.response_service.success(result);
  }

  @Post(':id/close')
  @Permissions('store:cash_registers:close_session')
  @HttpCode(HttpStatus.OK)
  async closeSession(@Param('id') id: string, @Body() dto: CloseSessionDto) {
    // QUI-1171 — cierre ciego: la respuesta confirma el cierre sin montos.
    const blind_close = await this.sessions_service.isBlindClose();
    const session = await this.sessions_service.closeSession(+id, dto, {
      blind_close,
    });
    const body = blind_close
      ? this.sessions_service.toBlindCloseResult(session)
      : session;
    return this.response_service.success(
      body,
      'Session closed successfully',
    );
  }

  @Post(':id/suspend')
  @Permissions('store:cash_registers:close_session')
  @HttpCode(HttpStatus.OK)
  async suspendSession(@Param('id') id: string) {
    const session = await this.sessions_service.suspendSession(+id);
    return this.response_service.success(
      session,
      'Session suspended successfully',
    );
  }

  // --- Movement sub-resource ---

  @Get(':sessionId/movements')
  @Permissions('store:cash_registers:movements')
  async getMovements(@Param('sessionId') sessionId: string) {
    // QUI-1171 — caja abierta con cierre ciego: solo movimientos manuales.
    const status = await this.sessions_service.getSessionStatus(+sessionId);
    const movements = await this.sessions_service.visibleMovements(
      status,
      await this.movements_service.findBySession(+sessionId),
    );
    return this.response_service.success(movements);
  }

  @Post(':sessionId/movements')
  @Permissions('store:cash_registers:movements')
  @HttpCode(HttpStatus.CREATED)
  async createMovement(
    @Param('sessionId') sessionId: string,
    @Body() dto: CreateMovementDto,
  ) {
    const movement = await this.movements_service.createManualMovement(
      +sessionId,
      dto,
    );
    return this.response_service.success(
      movement,
      'Movement recorded successfully',
    );
  }
}
