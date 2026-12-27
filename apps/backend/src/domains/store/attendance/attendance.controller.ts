import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { emitReportExport } from '@common/reports/report-export';
import { ResponseService } from '@common/responses/response.service';
import { extractClientIpOptional } from '@common/utils/client-ip.util';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import {
  ATTENDANCE_CONFIGURE_PERMISSION,
  ATTENDANCE_CORRECT_PERMISSION,
  ATTENDANCE_READ_PERMISSION,
} from './attendance.constants';
import { AttendanceActor } from './attendance.engine';
import { AttendanceMarksService } from './attendance-marks.service';
import { AttendanceReportService } from './attendance-report.service';
import { AttendanceSettingsService } from './attendance-settings.service';
import {
  AcceptConsentDto,
  AttendanceReportQueryDto,
  CorrectAttendanceDto,
  CreateExclusionDto,
  MyAttendanceQueryDto,
  PositionDto,
  SaveAttendanceSettingsDto,
  TestLocationDto,
} from './dto';

type StaffRequest = Request & { user: AttendanceActor };

/**
 * QUI-1375 · Asistencia de la tienda del token.
 *
 * Las rutas `me/*` no piden permiso: solo tocan lo de quien llama, y para
 * marcar el servicio exige que esté en la lista de quienes marcan. Un rol
 * personalizado al que la tienda le pide marcar no puede quedar bloqueado.
 */
@Controller('store/attendance')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class AttendanceController {
  constructor(
    private readonly marks: AttendanceMarksService,
    private readonly report: AttendanceReportService,
    private readonly settings: AttendanceSettingsService,
    private readonly responseService: ResponseService,
  ) {}

  @Get('me/status')
  async status(@Req() req: StaffRequest) {
    return this.responseService.success(await this.marks.status(req.user));
  }

  @Get('me/consent')
  async consent(@Req() req: StaffRequest) {
    return this.responseService.success(await this.marks.consent(req.user));
  }

  @Post('me/consent')
  async acceptConsent(@Req() req: StaffRequest, @Body() dto: AcceptConsentDto) {
    return this.responseService.success(
      await this.marks.acceptConsent(req.user, dto.version, {
        ip_address: extractClientIpOptional(req),
        user_agent: req.get('user-agent') || undefined,
      }),
    );
  }

  @Post('me/check-in')
  async checkIn(@Req() req: StaffRequest, @Body() dto: PositionDto) {
    return this.responseService.success(
      await this.marks.checkIn(req.user, dto),
      'Entrada registrada',
    );
  }

  @Post('me/check-out')
  async checkOut(@Req() req: StaffRequest, @Body() dto: PositionDto) {
    return this.responseService.success(
      await this.marks.checkOut(req.user, dto),
      'Salida registrada',
    );
  }

  /** Solo lo propio: el servicio fuerza a quien consulta. */
  @Get('me/records')
  async mine(@Req() req: StaffRequest, @Query() query: MyAttendanceQueryDto) {
    return this.paginated(await this.report.mine(req.user, query));
  }

  @Get('live')
  @Permissions(ATTENDANCE_READ_PERMISSION)
  async live(@Req() req: StaffRequest) {
    return this.responseService.success(await this.report.live(req.user));
  }

  @Get('people')
  @Permissions(ATTENDANCE_READ_PERMISSION)
  async people(@Req() req: StaffRequest) {
    return this.responseService.success(await this.report.people(req.user));
  }

  @Get('records')
  @Permissions(ATTENDANCE_READ_PERMISSION)
  async records(
    @Req() req: StaffRequest,
    @Query() query: AttendanceReportQueryDto,
  ) {
    return this.paginated(await this.report.records(req.user, query));
  }

  @Get('records/export')
  @Permissions(ATTENDANCE_READ_PERMISSION)
  async export(
    @Req() req: StaffRequest,
    @Query() query: AttendanceReportQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const { sheets, context } = await this.report.workbook(req.user, query);
    await emitReportExport(res, 'asistencia', sheets, context);
  }

  @Get('records/:id/marks')
  @Permissions(ATTENDANCE_READ_PERMISSION)
  async history(
    @Req() req: StaffRequest,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.responseService.success(await this.report.marks(req.user, id));
  }

  @Post('corrections')
  @Permissions(ATTENDANCE_CORRECT_PERMISSION)
  async correct(@Req() req: StaffRequest, @Body() dto: CorrectAttendanceDto) {
    return this.responseService.success(
      await this.report.correct(req.user, dto),
      'Asistencia corregida',
    );
  }

  @Get('settings')
  @Permissions(ATTENDANCE_CONFIGURE_PERMISSION)
  async getSettings(@Req() req: StaffRequest) {
    return this.responseService.success(await this.settings.get(req.user));
  }

  @Put('settings')
  @Permissions(ATTENDANCE_CONFIGURE_PERMISSION)
  async saveSettings(
    @Req() req: StaffRequest,
    @Body() dto: SaveAttendanceSettingsDto,
  ) {
    return this.responseService.success(
      await this.settings.save(req.user, dto),
      'Asistencia guardada',
    );
  }

  @Post('settings/test-location')
  @Permissions(ATTENDANCE_CONFIGURE_PERMISSION)
  async testLocation(@Req() req: StaffRequest, @Body() dto: TestLocationDto) {
    return this.responseService.success(
      await this.settings.test(req.user, dto),
    );
  }

  @Get('exclusions')
  @Permissions(ATTENDANCE_CONFIGURE_PERMISSION)
  async exclusions(@Req() req: StaffRequest) {
    return this.responseService.success(
      await this.settings.exclusions(req.user),
    );
  }

  @Post('exclusions')
  @Permissions(ATTENDANCE_CONFIGURE_PERMISSION)
  async exclude(@Req() req: StaffRequest, @Body() dto: CreateExclusionDto) {
    return this.responseService.success(
      await this.settings.exclude(req.user, dto),
      'Persona excluida',
    );
  }

  @Delete('exclusions/:id')
  @Permissions(ATTENDANCE_CONFIGURE_PERMISSION)
  async removeExclusion(
    @Req() req: StaffRequest,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.responseService.success(
      await this.settings.removeExclusion(req.user, id),
      'Exclusión quitada',
    );
  }

  private paginated(
    result: Awaited<ReturnType<AttendanceReportService['records']>>,
  ) {
    return this.responseService.paginated(
      result.data,
      result.total,
      result.page,
      result.limit,
      undefined,
      undefined,
      { summary: result.summary, timezone: result.timezone },
    );
  }
}
