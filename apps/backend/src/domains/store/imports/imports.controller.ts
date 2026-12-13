import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import { ResponseService } from '@common/responses/response.service';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { IMPORT_PERMISSIONS } from './contracts/imports-contract';
import { CreateImportRunDto } from './dto/create-import-run.dto';
import { ImportRunsService } from './runs/import-runs.service';

/**
 * Universal importer — run endpoints (odd/tasks/importador-universal.md §2.1
 * etapa 0, §5, §7; T0.5). The store comes from the context; the run is
 * addressed only by its `public_id`.
 *
 * - Create and cancel require `store:imports:use`.
 * - Reading a run requires `use` or `read`; the service then shows it only to
 *   the user who started it, or to holders of `store:imports:read` (history).
 */
@Controller('store/imports')
@UseGuards(PermissionsGuard)
export class ImportsController {
  constructor(
    private readonly runs: ImportRunsService,
    private readonly responseService: ResponseService,
  ) {}

  @ApiOperation({
    summary: 'Crear una importación y encolar su análisis',
  })
  @Post()
  @Permissions(IMPORT_PERMISSIONS.use)
  async create(@Body() dto: CreateImportRunDto) {
    const view = await this.runs.create({
      context: dto.context
        ? { module: dto.context.module, movement: dto.context.movement }
        : undefined,
      origin: 'ui',
    });
    return this.responseService.success(view, 'Importación creada');
  }

  @ApiOperation({
    summary: 'Estado de una importación (respaldo por consulta del progreso)',
  })
  @Get(':public_id')
  @Permissions(IMPORT_PERMISSIONS.use, IMPORT_PERMISSIONS.read)
  async get(@Param('public_id') publicId: string) {
    return this.responseService.success(await this.runs.getView(publicId));
  }

  @ApiOperation({
    summary: 'Cancelar una importación en análisis o en vista previa',
  })
  @Post(':public_id/cancel')
  @HttpCode(HttpStatus.OK)
  @Permissions(IMPORT_PERMISSIONS.use)
  async cancel(@Param('public_id') publicId: string) {
    return this.responseService.success(
      await this.runs.cancel(publicId),
      'Importación cancelada',
    );
  }
}
