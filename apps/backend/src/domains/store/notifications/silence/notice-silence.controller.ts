import { Body, Controller, Delete, Get, Put, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthenticatedRequest } from '@common/interfaces/authenticated-request.interface';
import { ResponseService } from '@common/responses/response.service';
import { PauseNoticesDto, SaveQuietScheduleDto } from './notice-silence.dto';
import { NoticeSilenceService } from './notice-silence.service';

/**
 * QUI-1395 · «Avisos a mi manera». El usuario sale del token: nadie cambia el
 * silencio de otra persona ni el de la tienda.
 */
@ApiTags('Auth')
@ApiBearerAuth()
@Controller('auth/settings/notices')
export class NoticeSilenceController {
  constructor(
    private readonly silence: NoticeSilenceService,
    private readonly response: ResponseService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Mi horario sin molestar y mi pausa de avisos' })
  async mine(@Req() req: AuthenticatedRequest) {
    return this.response.success(await this.view(req));
  }

  @Put('quiet')
  @ApiOperation({ summary: 'Guardar mi horario sin molestar' })
  async quiet(@Req() req: AuthenticatedRequest, @Body() dto: SaveQuietScheduleDto) {
    const { enabled, days, start, end, applies_to } = dto;
    await this.silence.saveQuiet(req.user.id, { enabled, days, start, end, applies_to });
    return this.response.success(await this.view(req), 'Horario guardado');
  }

  @Put('pause')
  @ApiOperation({ summary: 'Pausar mis avisos por un rato, o reanudarlos' })
  async pause(@Req() req: AuthenticatedRequest, @Body() dto: PauseNoticesDto) {
    await this.silence.pause(req.user.id, req.user.store_id ?? null, dto.length);
    return this.response.success(await this.view(req), dto.length ? 'Avisos en pausa' : 'Avisos reanudados');
  }

  @Delete()
  @ApiOperation({ summary: 'Volver a los ajustes de fábrica' })
  async reset(@Req() req: AuthenticatedRequest) {
    await this.silence.reset(req.user.id);
    return this.response.success(await this.view(req), 'Ajustes de fábrica');
  }

  private view(req: AuthenticatedRequest) {
    return this.silence.view(req.user.id, req.user.store_id ?? null);
  }
}
