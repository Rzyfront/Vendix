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
  ParseIntPipe,
  UploadedFile,
  UseInterceptors,
  UseGuards,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { AiScanJobService } from '@common/ai-scan-jobs/ai-scan-job.service';
import { memoryStorage } from 'multer';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { ResolutionsService } from './resolutions.service';
import { FiscalEmissionPendingService } from '@common/services/fiscal-emission-pending.service';
import { RequestContextService } from '@common/context/request-context.service';
import { ResolutionScannerService } from './resolution-scanner.service';
import { ResponseService } from '../../../../common/responses/response.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { CreateResolutionDto } from './dto/create-resolution.dto';
import { UpdateResolutionDto } from './dto/update-resolution.dto';
import { ArchiveResolutionDto } from './dto/archive-resolution.dto';
import { CheckNotePrefixQueryDto } from './dto/check-note-prefix-query.dto';
import { ListResolutionsQueryDto } from './dto/list-resolutions-query.dto';

/** Accepted by the scanner; anything else is rejected before touching the AI. */
const SCAN_ALLOWED_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/pdf',
];

/*
 * NOTA sobre el guard: hasta este cambio la clase no declaraba `PermissionsGuard`,
 * así que los `@Permissions` de abajo eran decoración inerte —Nest sólo los lee si
 * hay un guard que los consulte—. Verificado empíricamente: un usuario de rol
 * `cashier` sin un solo permiso `invoicing:*` obtenía 200 en las lecturas y
 * alcanzaba la capa de servicio en los `DELETE` (404 con `error_code` de dominio,
 * prueba de que la autorización no se evaluaba). No es un permiso nuevo ni una
 * restricción nueva: es hacer efectiva la que el archivo ya declaraba. Mismo
 * criterio que `pos/pos-fiscal.controller.ts`.
 */
@Controller('store/invoicing/resolutions')
@UseGuards(PermissionsGuard)
export class ResolutionsController {
  constructor(
    private readonly resolutions_service: ResolutionsService,
    private readonly response_service: ResponseService,
    private readonly resolution_scanner_service: ResolutionScannerService,
    private readonly ai_scan_job_service: AiScanJobService,
    private readonly emission_pending: FiscalEmissionPendingService,
  ) {}

  /** F5-R1: a saved, archived or removed resolution changes the pending list. */
  private async invalidatePending(): Promise<void> {
    const organization_id = RequestContextService.getContext()?.organization_id;
    if (typeof organization_id === 'number') {
      await this.emission_pending.invalidate(organization_id);
    }
  }

  @Get()
  @Permissions('invoicing:read')
  async findAll(@Query() query: ListResolutionsQueryDto) {
    const result = await this.resolutions_service.findAll(
      query.include_archived === true,
    );
    return this.response_service.success(result);
  }

  /** Declarado ANTES de `:id` para que `ParseIntPipe` no capture `in-use`. */
  @Get('in-use')
  @Permissions('invoicing:read')
  async findInUse() {
    const result = await this.resolutions_service.findInUse();
    return this.response_service.success(result);
  }

  /**
   * QUI-1431 · Aviso del formulario: si otra cuenta con el mismo NIT ya usa ese
   * prefijo de notas. Declarado ANTES de `:id`, como `in-use`.
   */
  @Get('note-prefix')
  @Permissions('invoicing:read')
  async checkNotePrefix(@Query() query: CheckNotePrefixQueryDto) {
    const result = await this.resolutions_service.checkNotePrefix(query);
    return this.response_service.success(result);
  }

  /**
   * R5e · Consecutivos liberados de la tienda (solo lectura): qué número se
   * liberó, por qué, de qué documento y en cuál se reutilizó. `resolution_id`
   * opcional para el detalle de una resolución.
   */
  @Get('recycled-numbers')
  @Permissions('invoicing:read')
  async findRecycledNumbers(
    @Query('resolution_id', new ParseIntPipe({ optional: true }))
    resolution_id?: number,
  ) {
    const result =
      await this.resolutions_service.findRecycledNumbers(resolution_id);
    return this.response_service.success(result);
  }

  /**
   * `ParseIntPipe` en todos los `:id` de este controlador, como en
   * `DianConfigController`: sin él, `+id` sobre un identificador no numérico
   * producía `NaN` y Prisma lo rechazaba contra la columna `Int` con un 500,
   * cuando lo correcto es un 400 — la petición está mal formada, el servidor no
   * falló. Con un id numérico inexistente la respuesta ya era el 404 esperado.
   *
   * `POST scan` no queda atrapado por el pipe aunque se declare más abajo: es
   * otro verbo, y este `:id` solo captura GET.
   */
  @Get(':id')
  @Permissions('invoicing:read')
  async findOne(@Param('id', ParseIntPipe) id: number) {
    const result = await this.resolutions_service.findOne(id);
    return this.response_service.success(result);
  }

  /**
   * Reads a DIAN resolution document and answers the extracted fields. Writes
   * nothing: the user reviews the result and then calls `POST /` or
   * `PATCH /:id` explicitly, so a mis-read never lands in the numbering table.
   */
  @Post('scan/async')
  @Permissions('invoicing:write')
  @HttpCode(HttpStatus.ACCEPTED)
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } }))
  async scanAsync(@UploadedFile() file: Express.Multer.File) {
    if (!file) {
      throw new VendixHttpException(ErrorCodes.RESOLUTION_SCAN_NO_FILE);
    }
    if (!SCAN_ALLOWED_MIME_TYPES.includes(file.mimetype)) {
      throw new VendixHttpException(ErrorCodes.RESOLUTION_SCAN_INVALID_FILE);
    }
    await this.resolution_scanner_service.assertReady();
    const { job_id } = await this.ai_scan_job_service.enqueue(
      'dian_resolution',
      [file],
    );
    return this.response_service.success({ job_id }, 'Escaneo encolado');
  }

  @Post()
  @Permissions('invoicing:write')
  @HttpCode(HttpStatus.CREATED)
  async create(@Body() create_dto: CreateResolutionDto) {
    const result = await this.resolutions_service.create(create_dto);
    await this.invalidatePending();
    return this.response_service.success(
      result,
      'Resolution created successfully',
    );
  }

  @Patch(':id')
  @Permissions('invoicing:write')
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() update_dto: UpdateResolutionDto,
  ) {
    const result = await this.resolutions_service.update(id, update_dto);
    await this.invalidatePending();
    return this.response_service.success(
      result,
      'Resolution updated successfully',
    );
  }

  @Post(':id/archive')
  @Permissions('invoicing:delete')
  @HttpCode(HttpStatus.OK)
  async archive(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: ArchiveResolutionDto,
  ) {
    const result = await this.resolutions_service.archive(id, dto);
    await this.invalidatePending();
    return this.response_service.success(result, 'Resolution archived');
  }

  @Delete(':id')
  @Permissions('invoicing:delete')
  async remove(@Param('id', ParseIntPipe) id: number) {
    const result = await this.resolutions_service.remove(id);
    await this.invalidatePending();
    return this.response_service.success(result, 'Resolution archived');
  }
}
