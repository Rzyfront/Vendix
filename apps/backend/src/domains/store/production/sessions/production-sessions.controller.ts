import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { ProductionSessionsService } from './production-sessions.service';
import {
  CloseProductionSessionDto,
  StartProductionSessionDto,
} from './production-session.dto';

/**
 * Sesión de producción del día. La comparten Producción (cocina) y Planta
 * (manufactura), así que acepta los permisos de cualquiera de las dos: leer
 * con los de lectura, iniciar/cerrar con los mismos que iniciar una orden.
 * Sin try/catch: los VendixHttpException llegan al filtro global.
 */
@Controller('store/production-sessions')
@UseGuards(PermissionsGuard)
export class ProductionSessionsController {
  constructor(
    private readonly sessionsService: ProductionSessionsService,
    private readonly responseService: ResponseService,
  ) {}

  /** Sesión abierta (activa o vencida) del usuario actual, o `session: null`. */
  @Get('current')
  @Permissions('store:production_orders:read', 'store:manufacturing:orders:read')
  async current() {
    const result = await this.sessionsService.getCurrent();
    return this.responseService.success(result, 'Sesión de producción obtenida');
  }

  /** Inicia la sesión del día (idempotente; cierra la vencida si la hay). */
  @Post('start')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:production_orders:update', 'store:manufacturing:orders:update')
  async start(@Body() dto: StartProductionSessionDto) {
    const result = await this.sessionsService.start(dto);
    return this.responseService.success(result, 'Sesión de producción iniciada');
  }

  /** «Finalizar día»: cierra la sesión y congela su resumen. */
  @Post(':id/close')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:production_orders:update', 'store:manufacturing:orders:update')
  async close(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CloseProductionSessionDto,
  ) {
    const result = await this.sessionsService.close(id, dto);
    return this.responseService.success(result, 'Sesión de producción cerrada');
  }

  @Get(':id')
  @Permissions('store:production_orders:read', 'store:manufacturing:orders:read')
  async findOne(@Param('id', ParseIntPipe) id: number) {
    const result = await this.sessionsService.findOne(id);
    return this.responseService.success(result, 'Sesión de producción obtenida');
  }
}
