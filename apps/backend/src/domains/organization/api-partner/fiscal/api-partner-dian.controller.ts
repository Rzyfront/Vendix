import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';

import { ResponseService } from '@common/responses/response.service';

import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { Roles } from '../../../auth/decorators/roles.decorator';
import { UserRole } from '../../../auth/enums/user-role.enum';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { RolesGuard } from '../../../auth/guards/roles.guard';
import { UpdateDianConfigDto } from '../../../store/invoicing/dian-config/dto/update-dian-config.dto';
import { CreateTenantDianConfigDto } from '../../../superadmin/tenant-config/dto/create-tenant-dian-config.dto';
import { TenantDianConfigController } from '../../../superadmin/tenant-config/tenant-dian-config.controller';
import { TenantDirectoryService } from '../../../superadmin/tenant-config/tenant-directory.service';

import {
  API_PARTNER_FISCAL_PERMISSION as P,
  buildApiPartnerFiscalCapabilities,
} from './api-partner-fiscal-capabilities.util';

/** El segmento de alcance de la consola: el aliado solo alcanza tiendas. */
const STORES = 'stores' as const;

interface PartnerRequest {
  user?: {
    id?: number;
    email?: string;
    permissions?: Array<{ name?: string; status?: string }>;
  };
}

/**
 * «Configurar DIAN» del aliado (C2b): la consola DIAN por tienda de super
 * admin, acotada a los comercios de la organización del aliado.
 *
 * NO REIMPLEMENTA NADA. Cada handler delega en `TenantDianConfigController` de
 * super admin, instanciado en `ApiPartnerFiscalModule` con
 * `ApiPartnerStoreContextRunner` en lugar del runner de super admin. Ese
 * runner es el que garantiza que `:merchantId` sea una tienda de la
 * organización del contexto con operación fiscal por tienda; todo lo demás
 * (redacción de secretos, certificado, set de pruebas, promoción) es el mismo
 * código que usa soporte.
 *
 * Solo owner/admin del aliado, con los permisos de facturación de
 * organización ya existentes. El aliado no entra a la tienda: no hay
 * excepción a K1/K2.
 */
@ApiTags('Aliado API - Configurar DIAN')
@Controller('organization/api-partner/merchants/:merchantId')
@UseGuards(PermissionsGuard, RolesGuard)
@Roles(UserRole.OWNER, UserRole.ADMIN)
export class ApiPartnerDianController {
  constructor(
    private readonly rail: TenantDianConfigController,
    private readonly directory: TenantDirectoryService,
    private readonly response: ResponseService,
  ) {}

  // ------------------------------------------------------------------
  // Perfil del comercio para la consola (cabecera, NIT, capacidades)
  // ------------------------------------------------------------------

  @Get('fiscal-profile')
  @Permissions(P.dianRead)
  @ApiOperation({ summary: 'Perfil fiscal del comercio para la consola DIAN' })
  async profile(
    @Req() req: PartnerRequest,
    @Param('merchantId', ParseIntPipe) merchantId: number,
  ) {
    const profile = await this.directory.getProfile({
      kind: 'store',
      store_id: merchantId,
    });
    return this.response.success(
      { ...profile, capabilities: buildApiPartnerFiscalCapabilities(req.user) },
      'Perfil fiscal del comercio obtenido',
    );
  }

  // ------------------------------------------------------------------
  // Lecturas — literales ANTES de `:configId`
  // ------------------------------------------------------------------

  @Get('invoicing/dian-config')
  @Permissions(P.dianRead)
  getConfigs(@Req() req: PartnerRequest, @Param('merchantId', ParseIntPipe) id: number) {
    return this.rail.getConfigs(req, STORES, id);
  }

  @Get('invoicing/dian-config/dashboard')
  @Permissions(P.dianRead)
  getDashboard(@Req() req: PartnerRequest, @Param('merchantId', ParseIntPipe) id: number) {
    return this.rail.getDashboard(req, STORES, id);
  }

  @Get('invoicing/dian-config/emission-status')
  @Permissions(P.dianRead)
  getEmissionStatus(@Req() req: PartnerRequest, @Param('merchantId', ParseIntPipe) id: number) {
    return this.rail.getEmissionStatus(req, STORES, id);
  }

  @Get('invoicing/dian-config/audit-logs')
  @Permissions(P.dianRead)
  getAuditLogs(
    @Req() req: PartnerRequest,
    @Param('merchantId', ParseIntPipe) id: number,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('config_id') config_id?: string,
  ) {
    return this.rail.getAuditLogs(req, STORES, id, page, limit, config_id);
  }

  @Get('invoicing/dian-config/fiscal-readiness')
  @Permissions(P.dianRead)
  @ApiOperation({
    summary:
      'Los cuatro ejes del comercio (factura, documento soporte, nómina, documento equivalente); un eje sin configurar sale not_started',
  })
  getFiscalReadiness(@Req() req: PartnerRequest, @Param('merchantId', ParseIntPipe) id: number) {
    return this.rail.getFiscalReadiness(req, STORES, id);
  }

  @Get('invoicing/overview')
  @Permissions(P.dianRead)
  getOverview(@Req() req: PartnerRequest, @Param('merchantId', ParseIntPipe) id: number) {
    return this.rail.getOverview(req, STORES, id);
  }

  @Get('invoicing/dian-config/:configId')
  @Permissions(P.dianRead)
  getConfigById(
    @Req() req: PartnerRequest,
    @Param('merchantId', ParseIntPipe) id: number,
    @Param('configId', ParseIntPipe) configId: number,
  ) {
    return this.rail.getConfigById(req, STORES, id, configId);
  }

  @Get('invoicing/dian-config/:configId/production-readiness')
  @Permissions(P.dianRead)
  getProductionReadiness(
    @Req() req: PartnerRequest,
    @Param('merchantId', ParseIntPipe) id: number,
    @Param('configId', ParseIntPipe) configId: number,
  ) {
    return this.rail.getProductionReadiness(req, STORES, id, configId);
  }

  @Get('invoicing/dian-config/:configId/test-results')
  @Permissions(P.dianRead)
  getTestResults(
    @Req() req: PartnerRequest,
    @Param('merchantId', ParseIntPipe) id: number,
    @Param('configId', ParseIntPipe) configId: number,
  ) {
    return this.rail.getTestResults(req, STORES, id, configId);
  }

  @Get('invoicing/dian-config/:configId/test-set-status')
  @Permissions(P.dianRead)
  checkTestSetStatus(
    @Req() req: PartnerRequest,
    @Param('merchantId', ParseIntPipe) id: number,
    @Param('configId', ParseIntPipe) configId: number,
  ) {
    return this.rail.checkTestSetStatus(req, STORES, id, configId);
  }

  @Get('invoicing/dian-config/:configId/test-set-documents')
  @Permissions(P.dianRead)
  getTestSetDocuments(
    @Req() req: PartnerRequest,
    @Param('merchantId', ParseIntPipe) id: number,
    @Param('configId', ParseIntPipe) configId: number,
  ) {
    return this.rail.getTestSetDocuments(req, STORES, id, configId);
  }

  @Get('invoicing/dian-config/:configId/run-test-set/:jobId')
  @Permissions(P.dianRead)
  async getTestSetJobStatus(
    @Req() req: PartnerRequest,
    @Param('merchantId', ParseIntPipe) id: number,
    @Param('configId', ParseIntPipe) configId: number,
    @Param('jobId') jobId: string,
  ) {
    // La cola `dian-test-set` es compartida por todos los tenants y el
    // servicio solo compara el `config_id` del job. Super admin ve todo; el
    // aliado no: la configuración debe ser de ESTA tienda (404 si no), igual
    // que hace el rail de tienda antes de leer el job.
    await this.rail.getConfigById(req, STORES, id, configId);
    return this.rail.getTestSetJobStatus(req, STORES, id, configId, jobId);
  }

  // ------------------------------------------------------------------
  // Escrituras
  // ------------------------------------------------------------------

  @Post('invoicing/dian-config')
  @Permissions(P.dianWrite)
  @HttpCode(HttpStatus.CREATED)
  create(
    @Req() req: PartnerRequest,
    @Param('merchantId', ParseIntPipe) id: number,
    @Body() dto: CreateTenantDianConfigDto,
  ) {
    return this.rail.create(req, STORES, id, dto);
  }

  @Post('invoicing/dian-config/upload-certificate')
  @Permissions(P.dianWrite)
  @HttpCode(HttpStatus.OK)
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FileInterceptor('certificate'))
  uploadCertificate(
    @Req() req: PartnerRequest,
    @Param('merchantId', ParseIntPipe) id: number,
    @UploadedFile() file: Express.Multer.File,
    @Body('password') password: string,
    @Body('config_id') config_id: string,
  ) {
    return this.rail.uploadCertificate(req, STORES, id, file, password, config_id);
  }

  @Patch('invoicing/dian-config/:configId')
  @Permissions(P.dianWrite)
  update(
    @Req() req: PartnerRequest,
    @Param('merchantId', ParseIntPipe) id: number,
    @Param('configId', ParseIntPipe) configId: number,
    @Body() dto: UpdateDianConfigDto,
  ) {
    return this.rail.update(req, STORES, id, configId, dto);
  }

  @Delete('invoicing/dian-config/:configId')
  @Permissions(P.dianWrite)
  deleteConfig(
    @Req() req: PartnerRequest,
    @Param('merchantId', ParseIntPipe) id: number,
    @Param('configId', ParseIntPipe) configId: number,
  ) {
    return this.rail.deleteConfig(req, STORES, id, configId);
  }

  @Patch('invoicing/dian-config/:configId/set-default')
  @Permissions(P.dianWrite)
  setDefault(
    @Req() req: PartnerRequest,
    @Param('merchantId', ParseIntPipe) id: number,
    @Param('configId', ParseIntPipe) configId: number,
  ) {
    return this.rail.setDefault(req, STORES, id, configId);
  }

  @Post('invoicing/dian-config/:configId/test-connection')
  @Permissions(P.dianWrite)
  @HttpCode(HttpStatus.OK)
  testConnection(
    @Req() req: PartnerRequest,
    @Param('merchantId', ParseIntPipe) id: number,
    @Param('configId', ParseIntPipe) configId: number,
  ) {
    return this.rail.testConnection(req, STORES, id, configId);
  }

  @Post('invoicing/dian-config/:configId/run-test-set')
  @Permissions(P.dianWrite)
  @HttpCode(HttpStatus.ACCEPTED)
  runTestSet(
    @Req() req: PartnerRequest,
    @Param('merchantId', ParseIntPipe) id: number,
    @Param('configId', ParseIntPipe) configId: number,
    @Body('resolution_id', ParseIntPipe) resolutionId: number,
    @Query('smoke') smoke?: string,
    @Query('validate') validate?: string,
  ) {
    return this.rail.runTestSet(req, STORES, id, configId, resolutionId, smoke, validate);
  }

  @Post('invoicing/dian-config/:configId/abandon-test-set')
  @Permissions(P.dianWrite)
  abandonTestSet(
    @Req() req: PartnerRequest,
    @Param('merchantId', ParseIntPipe) id: number,
    @Param('configId', ParseIntPipe) configId: number,
  ) {
    return this.rail.abandonTestSet(req, STORES, id, configId);
  }

  @Post('invoicing/dian-config/:configId/promote-to-production')
  @Permissions(P.dianWrite)
  @HttpCode(HttpStatus.OK)
  promoteToProduction(
    @Req() req: PartnerRequest,
    @Param('merchantId', ParseIntPipe) id: number,
    @Param('configId', ParseIntPipe) configId: number,
  ) {
    return this.rail.promoteToProduction(req, STORES, id, configId);
  }
}
