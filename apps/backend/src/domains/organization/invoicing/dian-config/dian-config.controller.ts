import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  HttpCode,
  HttpStatus,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  UploadedFiles,
  ParseIntPipe,
} from '@nestjs/common';
import { FileInterceptor, FilesInterceptor } from '@nestjs/platform-express';
import { AiScanJobService } from '@common/ai-scan-jobs/ai-scan-job.service';
import { memoryStorage } from 'multer';
import { OrgDianConfigService } from './dian-config.service';
import { DianConfigService } from '../../../store/invoicing/dian-config/dian-config.service';
import { DianNumberingRangeService } from '../../../store/invoicing/dian-config/dian-numbering-range.service';
import { ApplyNumberingRangesDto } from '../../../store/invoicing/dian-config/dto/apply-numbering-range.dto';
import { QueryNumberingRangeDto } from '../../../store/invoicing/dian-config/dto/query-numbering-range.dto';
import {
  CreateSupportTestNumberingDto,
  RunSupportTestSetDto,
} from '../../../store/invoicing/dian-config/dto/support-test-set.dto';
import { DianTestService } from '../../../store/invoicing/dian-config/dian-test.service';
import {
  DianHabilitationScannerService,
  MAX_HABILITATION_SCAN_FILES,
} from '../../../store/invoicing/dian-config/dian-habilitation-scanner.service';
import { assertScannableFiles } from '../../../store/invoicing/dian-config/habilitation-scan-files.util';
import { ResponseService } from '../../../../common/responses/response.service';
import { S3Service } from '../../../../common/services/s3.service';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { CreateDianConfigDto } from '../../../store/invoicing/dian-config/dto/create-dian-config.dto';
import { UpdateDianConfigDto } from '../../../store/invoicing/dian-config/dto/update-dian-config.dto';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { ManualCertificateIssuerAdapter } from '../../../store/invoicing/dian-config/certificates/manual-certificate-issuer.adapter';
import { buildDianCertificateS3Key } from '../../../store/invoicing/dian-config/certificates/certificate-s3-key.util';

@Controller('organization/invoicing/dian-config')
@UseGuards(PermissionsGuard)
export class OrgDianConfigController {
  constructor(
    private readonly dian_config_service: OrgDianConfigService,
    private readonly dian_test_service: DianTestService,
    private readonly certificate_adapter: ManualCertificateIssuerAdapter,
    private readonly response_service: ResponseService,
    private readonly s3_service: S3Service,
    private readonly habilitation_scanner_service: DianHabilitationScannerService,
    private readonly ai_scan_job_service: AiScanJobService,
    private readonly store_dian_config_service: DianConfigService,
    private readonly dian_numbering_range_service: DianNumberingRangeService,
  ) {}

  @Get()
  @Permissions('organization:invoicing:dian:read')
  async getConfigs(@Query('store_id') store_id?: string) {
    const result = await this.dian_config_service.getConfigs(
      store_id ? parseInt(store_id, 10) : undefined,
    );
    return this.response_service.success(result);
  }

  /**
   * Estado fiscal agregado por eje. Declarada ANTES de `:id` para que la ruta
   * paramétrica no se la trague. Solo para `fiscal_scope=ORGANIZATION`.
   */
  @Get('fiscal-readiness')
  @Permissions('organization:invoicing:dian:read')
  async getFiscalReadiness() {
    await this.dian_config_service.assertOrganizationFiscalScope();
    const result = await this.store_dian_config_service.getFiscalReadiness();
    return this.response_service.success(result);
  }

  @Get(':id')
  @Permissions('organization:invoicing:dian:read')
  async getConfigById(@Param('id', ParseIntPipe) id: number) {
    const result = await this.dian_config_service.getConfigById(id);
    return this.response_service.success(result);
  }

  /**
   * Gemelo de `store/invoicing/dian-config/scan-habilitation`: el asistente de
   * activación fiscal corre bajo los dos namespaces según el `app_type` del
   * usuario, así que el escáner tiene que existir en ambos o el paso 3 pierde
   * la lectura por foto para toda organización.
   */
  @Post('scan-habilitation/async')
  @Permissions('organization:invoicing:dian:write')
  @HttpCode(HttpStatus.ACCEPTED)
  @UseInterceptors(
    FilesInterceptor('files', MAX_HABILITATION_SCAN_FILES + 1, { storage: memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } }),
  )
  async scanHabilitationAsync(@UploadedFiles() files: Express.Multer.File[]) {
    const valid_files = assertScannableFiles(files);
    await this.habilitation_scanner_service.assertReady();
    const { job_id } = await this.ai_scan_job_service.enqueue(
      'dian_habilitation',
      valid_files,
    );
    return this.response_service.success({ job_id }, 'Escaneo encolado');
  }

  @Post()
  @Permissions('organization:invoicing:dian:write')
  @HttpCode(HttpStatus.CREATED)
  async create(
    @Body() dto: CreateDianConfigDto & { store_id?: number },
  ) {
    const result = await this.dian_config_service.create(dto);
    return this.response_service.success(result);
  }

  @Patch(':id')
  @Permissions('organization:invoicing:dian:write')
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateDianConfigDto,
  ) {
    const result = await this.dian_config_service.update(id, dto);
    return this.response_service.success(result);
  }

  @Delete(':id')
  @Permissions('organization:invoicing:dian:write')
  async deleteConfig(@Param('id', ParseIntPipe) id: number) {
    await this.dian_config_service.deleteConfig(id);
    return this.response_service.success(null, 'Configuration deleted');
  }

  @Patch(':id/set-default')
  @Permissions('organization:invoicing:dian:write')
  async setDefault(@Param('id', ParseIntPipe) id: number) {
    const result = await this.dian_config_service.setDefault(id);
    return this.response_service.success(result);
  }

  /**
   * Upload a .p12 certificate file at organization level.
   * Resolves the target config (which still belongs to a store) and validates org ownership.
   */
  @Post('upload-certificate')
  @Permissions('organization:invoicing:dian:write')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(FileInterceptor('certificate'))
  async uploadCertificate(
    @UploadedFile() file: Express.Multer.File,
    @Body('password') password: string,
    @Body('config_id') config_id: string,
  ) {
    if (!file) {
      throw new VendixHttpException(ErrorCodes.DIAN_CERT_001);
    }

    if (!password) {
      throw new VendixHttpException(
        ErrorCodes.DIAN_CERT_002,
        'Certificate password is required',
      );
    }

    const config_id_int = parseInt(config_id, 10);

    // Ensure the config belongs to the org context before letting the cert in.
    const config = await this.dian_config_service.getConfigById(config_id_int);

    const validation = await this.certificate_adapter.validateCertificate({
      p12_buffer: file.buffer,
      password,
      expected_tax_id: config.nit,
      expected_dv: config.nit_dv,
    });

    if (!validation.valid) {
      if (validation.error?.includes('tax identifier')) {
        throw new VendixHttpException(ErrorCodes.DIAN_CERT_004);
      }
      if (validation.error?.includes('expired')) {
        throw new VendixHttpException(ErrorCodes.DIAN_CERT_003);
      }
      if (validation.error?.includes('password')) {
        throw new VendixHttpException(ErrorCodes.DIAN_CERT_002);
      }
      throw new VendixHttpException(ErrorCodes.DIAN_CERT_001, validation.error);
    }

    // Misma clave que en tienda y en la consola de tenants: el prefijo nombra al
    // dueño (organización + tienda o `org`), no solo al id de configuración.
    const s3_key = buildDianCertificateS3Key({
      organization_id: config.organization_id,
      store_id: config.store_id,
      dian_configuration_id: config_id_int,
    });
    await this.s3_service.uploadFile(
      file.buffer,
      s3_key,
      'application/x-pkcs12',
    );

    const result = await this.dian_config_service.updateCertificate(
      config_id_int,
      s3_key,
      password,
      validation.expires || null,
      validation,
    );

    return this.response_service.success({
      ...result,
      certificate_info: {
        subject: validation.subject,
        issuer: validation.issuer,
        expires: validation.expires,
        fingerprint: validation.fingerprint,
        serial_number: validation.serial_number,
        tax_id: validation.tax_id,
      },
    });
  }

  /**
   * Tests connectivity to DIAN web services for an org-scoped configuration.
   * Delegates to the shared DianTestService, which resolves the config by id
   * regardless of scope.
   */
  @Post(':id/test-connection')
  @Permissions('organization:invoicing:dian:write')
  @HttpCode(HttpStatus.OK)
  async testConnection(@Param('id', ParseIntPipe) id: number) {
    const result = await this.dian_test_service.testConnection(id);
    return this.response_service.success(result);
  }

  /**
   * Runs the DIAN enablement test set for an org-scoped configuration.
   * Delegates to the shared DianTestService, which resolves the config by id
   * regardless of scope.
   */
  @Post(':id/run-test-set')
  @Permissions('organization:invoicing:dian:write')
  @HttpCode(HttpStatus.ACCEPTED)
  async runTestSet(
    @Param('id', ParseIntPipe) id: number,
    @Body('resolution_id', ParseIntPipe) resolution_id: number,
    // Las dos vías de diagnóstico se exponen aquí también: una configuración de
    // organización se habilita por el mismo camino, y dejarla sin ellas obligaría
    // a diagnosticarla desde otra superficie con otro contexto fiscal.
    @Query('smoke') smoke?: string,
    @Query('validate') validate?: string,
  ) {
    const result = await this.dian_test_service.enqueueTestSet(
      id,
      resolution_id,
      {
        smoke: smoke === 'true' || smoke === '1',
        validate_only: validate === 'true' || validate === '1',
      },
    );
    return this.response_service.success(result);
  }

  /**
   * Sondeo del job. Misma guardia que en tienda: la `id` de configuración de la
   * ruta es lo que autoriza leer el resultado, porque los ids de BullMQ son
   * globales y `job.returnvalue` vive en Redis, fuera del scope de Prisma.
   */
  @Get(':id/run-test-set/:jobId')
  @Permissions('organization:invoicing:dian:read')
  async getTestSetJobStatus(
    @Param('id', ParseIntPipe) id: number,
    @Param('jobId') job_id: string,
  ) {
    await this.dian_config_service.assertOrgOwnedConfig(id);
    const result = await this.dian_test_service.getTestSetJobStatus(job_id, id);
    return this.response_service.success(result);
  }

  /** Envía el set de documento soporte con las cantidades del portal de la DIAN. */
  @Post(':id/support-test-set')
  @Permissions('organization:invoicing:dian:write')
  @HttpCode(HttpStatus.ACCEPTED)
  async runSupportTestSet(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: RunSupportTestSetDto,
  ) {
    await this.dian_config_service.assertOrgOwnedConfig(id);
    const { resolution_id, ...support_composition } = dto;
    const result = await this.dian_test_service.enqueueTestSet(
      id,
      resolution_id,
      { support_composition },
    );
    return this.response_service.success(result);
  }

  /** Registra la numeración de pruebas del set, sin salir de la pantalla. */
  @Post(':id/support-test-set/numbering')
  @Permissions('organization:invoicing:dian:write')
  async createSupportTestNumbering(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CreateSupportTestNumberingDto,
  ) {
    await this.dian_config_service.assertOrgOwnedConfig(id);
    const result = await this.dian_test_service.createTestNumbering(id, dto);
    return this.response_service.success(result);
  }

  /** Envía las notas del set que esperaban a que la DIAN registrara su documento. */
  @Post(':id/transmit-deferred-notes')
  @Permissions('organization:invoicing:dian:write')
  @HttpCode(HttpStatus.OK)
  async transmitDeferredNotes(@Param('id', ParseIntPipe) id: number) {
    await this.dian_config_service.assertOrgOwnedConfig(id);
    const result = await this.dian_test_service.transmitDeferredNotes(id);
    return this.response_service.success(result, result.message);
  }

  @Get(':id/test-results')
  @Permissions('organization:invoicing:dian:read')
  async getTestResults(@Param('id', ParseIntPipe) id: number) {
    await this.dian_config_service.assertOrgOwnedConfig(id);
    const result = await this.dian_test_service.getTestResults(id);
    return this.response_service.success(result);
  }

  /**
   * Re-consulta el veredicto del set de pruebas (GetStatusZip) sin reenviar los
   * documentos. Gemelo del endpoint de tienda: el panel del paso 4 del asistente
   * corre bajo este namespace en organización.
   */
  @Get(':id/test-set-status')
  @Permissions('organization:invoicing:dian:read')
  async checkTestSetStatus(@Param('id', ParseIntPipe) id: number) {
    await this.dian_config_service.assertOrgOwnedConfig(id);
    const result = await this.dian_test_service.checkTestSetStatus(id);
    return this.response_service.success(result);
  }

  /** Estado documento a documento del lote enviado. Solo lectura. */
  @Get(':id/test-set-documents')
  @Permissions('organization:invoicing:dian:read')
  async getTestSetDocuments(@Param('id', ParseIntPipe) id: number) {
    await this.dian_config_service.assertOrgOwnedConfig(id);
    const result = await this.dian_test_service.getTestSetDocumentStatus(id);
    return this.response_service.success(result);
  }

  /** Descarta un lote que la DIAN nunca juzgó para poder enviar otro set. */
  @Post(':id/abandon-test-set')
  @Permissions('organization:invoicing:dian:write')
  async abandonTestSet(@Param('id', ParseIntPipe) id: number) {
    await this.dian_config_service.assertOrgOwnedConfig(id);
    const result = await this.dian_test_service.abandonTestSet(id);
    return this.response_service.success(result);
  }

  @Get(':id/numbering-ranges')
  @Permissions('organization:invoicing:dian:read')
  async getNumberingRanges(
    @Param('id', ParseIntPipe) id: number,
    @Query() query: QueryNumberingRangeDto,
  ) {
    await this.dian_config_service.assertOrgOwnedConfig(id);
    const result = await this.dian_numbering_range_service.queryRanges(
      id,
      query.environment,
    );
    return this.response_service.success(result);
  }

  /** 200 aunque algún rango falle: el desenlace viaja por elemento en `results`. */
  @Post(':id/numbering-ranges/apply')
  @Permissions('organization:invoicing:dian:write')
  @HttpCode(HttpStatus.OK)
  async applyNumberingRanges(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ApplyNumberingRangesDto,
  ) {
    await this.dian_config_service.assertOrgOwnedConfig(id);
    const result = await this.dian_numbering_range_service.applyRanges(id, dto);
    return this.response_service.updated(result);
  }

  @Get(':id/production-readiness')
  @Permissions('organization:invoicing:dian:read')
  async getProductionReadiness(@Param('id', ParseIntPipe) id: number) {
    await this.dian_config_service.assertOrgOwnedConfig(id);
    const result = await this.store_dian_config_service.getProductionReadiness(id);
    return this.response_service.success(result);
  }

  @Post(':id/promote-to-production')
  @Permissions('organization:invoicing:dian:write')
  @HttpCode(HttpStatus.OK)
  async promoteToProduction(@Param('id', ParseIntPipe) id: number) {
    await this.dian_config_service.assertOrgOwnedConfig(id);
    const result = await this.store_dian_config_service.promoteToProduction(id);
    return this.response_service.success(
      result,
      'Configuración DIAN promovida a producción',
    );
  }
}
