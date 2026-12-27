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
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsUUID } from 'class-validator';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { PlatformOrgService } from '../../../../common/services/platform-org.service';
import { ResponseService } from '../../../../common/responses/response.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { Roles } from '../../../auth/decorators/roles.decorator';
import { UserRole } from '../../../auth/enums/user-role.enum';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { RolesGuard } from '../../../auth/guards/roles.guard';
import { DianTestService } from '../../../store/invoicing/dian-config/dian-test.service';
import {
  CreateSupportTestNumberingDto,
  RunSupportTestSetDto,
} from '../../../store/invoicing/dian-config/dto/support-test-set.dto';
import { VendorSupportFiscalService } from '../../invoicing/vendor-support-documents/vendor-support-fiscal.service';

export class PrepareSupportTestSetDto {
  @IsUUID('all', {
    message:
      'El identificador del set de pruebas no tiene el formato que muestra el portal de la DIAN.',
  })
  test_set_id: string;
}

/**
 * Set de pruebas del documento soporte de la PLATAFORMA. Las rutas repiten las
 * de tienda y organización para que las tres pantallas usen el mismo panel;
 * el emisor es siempre la organización de la plataforma, sin tienda.
 */
@ApiTags('Superadmin Subscriptions - Fiscal Billing')
@Controller('superadmin/subscriptions/fiscal/support-document/dian-config')
@UseGuards(RolesGuard, PermissionsGuard)
@Roles(UserRole.SUPER_ADMIN)
export class PlatformSupportTestSetController {
  constructor(
    private readonly dianTest: DianTestService,
    private readonly supportFiscal: VendorSupportFiscalService,
    private readonly platformOrg: PlatformOrgService,
    private readonly response: ResponseService,
  ) {}

  @Post('prepare')
  @HttpCode(HttpStatus.OK)
  @Permissions('superadmin:subscriptions:fiscal:write')
  @ApiOperation({ summary: 'Guardar el identificador del set sin activar la emisión' })
  async prepare(@Body() dto: PrepareSupportTestSetDto) {
    return this.response.success(
      await this.supportFiscal.prepareTestSet(dto.test_set_id),
    );
  }

  @Get(':id/test-results')
  @Permissions('superadmin:subscriptions:fiscal:read')
  @ApiOperation({ summary: 'Resultado del set de documento soporte' })
  async getTestResults(@Param('id', ParseIntPipe) id: number) {
    return this.run(id, () => this.dianTest.getTestResults(id));
  }

  @Post(':id/support-test-set')
  @HttpCode(HttpStatus.ACCEPTED)
  @Permissions('superadmin:subscriptions:fiscal:write')
  @ApiOperation({ summary: 'Enviar el set de documento soporte' })
  async runTestSet(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: RunSupportTestSetDto,
  ) {
    const { resolution_id, ...support_composition } = dto;
    return this.run(id, () =>
      this.dianTest.enqueueTestSet(id, resolution_id, { support_composition }),
    );
  }

  @Post(':id/support-test-set/numbering')
  @Permissions('superadmin:subscriptions:fiscal:write')
  @ApiOperation({ summary: 'Registrar la numeración de pruebas del portal' })
  async createTestNumbering(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CreateSupportTestNumberingDto,
  ) {
    return this.run(id, () => this.dianTest.createTestNumbering(id, dto));
  }

  @Get(':id/run-test-set/:jobId')
  @Permissions('superadmin:subscriptions:fiscal:read')
  @ApiOperation({ summary: 'Avance del envío del set' })
  async getJobStatus(
    @Param('id', ParseIntPipe) id: number,
    @Param('jobId') job_id: string,
  ) {
    return this.run(id, () => this.dianTest.getTestSetJobStatus(job_id, id));
  }

  @Get(':id/test-set-status')
  @Permissions('superadmin:subscriptions:fiscal:read')
  @ApiOperation({ summary: 'Volver a consultar el veredicto de la DIAN' })
  async checkStatus(@Param('id', ParseIntPipe) id: number) {
    return this.run(id, () => this.dianTest.checkTestSetStatus(id));
  }

  @Post(':id/transmit-deferred-notes')
  @HttpCode(HttpStatus.OK)
  @Permissions('superadmin:subscriptions:fiscal:write')
  @ApiOperation({ summary: 'Enviar las notas del set que quedaron en espera' })
  async transmitDeferredNotes(@Param('id', ParseIntPipe) id: number) {
    return this.run(id, () => this.dianTest.transmitDeferredNotes(id));
  }

  @Post(':id/abandon-test-set')
  @HttpCode(HttpStatus.OK)
  @Permissions('superadmin:subscriptions:fiscal:write')
  @ApiOperation({ summary: 'Descartar un envío sin veredicto' })
  async abandon(@Param('id', ParseIntPipe) id: number) {
    return this.run(id, () => this.dianTest.abandonTestSet(id));
  }

  /** Solo la configuración de documento soporte de la plataforma, y como ella. */
  private async run<T>(id: number, fn: () => Promise<T>) {
    const { dian_configuration_id } = await this.supportFiscal.getSettings();
    if (dian_configuration_id !== id) {
      throw new VendixHttpException(
        ErrorCodes.DIAN_CONFIG_001,
        'La configuración no es la de documento soporte de la plataforma.',
        { dian_configuration_id: id },
      );
    }
    const { organization_id } = await this.platformOrg.requirePlatformContext();
    const result = await RequestContextService.runIsolated(
      {
        organization_id,
        store_id: undefined,
        user_id: RequestContextService.getUserId(),
        is_super_admin: true,
        is_owner: false,
        roles: ['super_admin'],
        permissions: [],
        app_type: 'VENDIX_ADMIN',
      },
      fn,
    );
    return this.response.success(result);
  }
}
