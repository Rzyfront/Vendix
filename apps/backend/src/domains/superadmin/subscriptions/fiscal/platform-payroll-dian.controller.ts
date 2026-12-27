import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiTags } from '@nestjs/swagger';

import { ResponseService } from '../../../../common/responses/response.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { Roles } from '../../../auth/decorators/roles.decorator';
import { UserRole } from '../../../auth/enums/user-role.enum';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { RolesGuard } from '../../../auth/guards/roles.guard';
import { RunPayrollTestSetDto } from '../../../store/payroll/dian-test-set/dto/run-payroll-test-set.dto';
import { PlatformPayrollDianDto } from './dto/platform-payroll-dian.dto';
import { PlatformPayrollDianService } from './platform-payroll-dian.service';

/**
 * Electronic payroll of the platform. Same paths as the store's
 * `dian-config/…`, so the shared screens only change their base.
 */
@ApiTags('Superadmin Subscriptions - Fiscal Billing')
@Controller('superadmin/subscriptions/fiscal/payroll/dian-config')
@UseGuards(RolesGuard, PermissionsGuard)
@Roles(UserRole.SUPER_ADMIN)
export class PlatformPayrollDianController {
  constructor(
    private readonly service: PlatformPayrollDianService,
    private readonly response: ResponseService,
  ) {}

  @Get()
  @Permissions('superadmin:subscriptions:fiscal:read')
  async list() {
    return this.response.success(await this.service.list());
  }

  @Post()
  @Permissions('superadmin:subscriptions:fiscal:write')
  @HttpCode(HttpStatus.CREATED)
  async create(@Body() dto: PlatformPayrollDianDto) {
    return this.response.success(await this.service.create(dto));
  }

  @Post('upload-certificate')
  @Permissions('superadmin:subscriptions:fiscal:write')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(FileInterceptor('certificate'))
  async uploadCertificate(
    @UploadedFile() file: Express.Multer.File,
    @Body('password') password: string,
    @Body('config_id', ParseIntPipe) config_id: number,
  ) {
    return this.response.success(
      await this.service.uploadCertificate(config_id, file, password),
      'Certificado cargado',
    );
  }

  @Get(':id')
  @Permissions('superadmin:subscriptions:fiscal:read')
  async get(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.service.get(id));
  }

  @Patch(':id')
  @Permissions('superadmin:subscriptions:fiscal:write')
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: PlatformPayrollDianDto,
  ) {
    return this.response.success(await this.service.update(id, dto));
  }

  @Post(':id/promote-to-production')
  @Permissions('superadmin:subscriptions:fiscal:write')
  @HttpCode(HttpStatus.OK)
  async promote(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(
      await this.service.promote(id),
      'Nómina electrónica activada',
    );
  }

  @Get(':id/payroll-test-set')
  @Permissions('superadmin:subscriptions:fiscal:read')
  async getTestSet(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.service.getTestSet(id));
  }

  @Post(':id/payroll-test-set')
  @Permissions('superadmin:subscriptions:fiscal:write')
  @HttpCode(HttpStatus.ACCEPTED)
  async sendTestSet(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: RunPayrollTestSetDto,
  ) {
    return this.response.success(await this.service.sendTestSet(id, dto));
  }

  @Post(':id/payroll-test-set/check')
  @Permissions('superadmin:subscriptions:fiscal:write')
  @HttpCode(HttpStatus.ACCEPTED)
  async checkTestSet(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.service.checkTestSet(id));
  }

  @Post(':id/payroll-test-set/confirm')
  @Permissions('superadmin:subscriptions:fiscal:write')
  @HttpCode(HttpStatus.OK)
  async confirmTestSet(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.service.confirmTestSet(id));
  }

  @Post(':id/payroll-test-set/reopen')
  @Permissions('superadmin:subscriptions:fiscal:write')
  @HttpCode(HttpStatus.OK)
  async reopenTestSet(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.service.reopenTestSet(id));
  }
}
