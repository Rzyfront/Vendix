import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { IMPORT_PERMISSIONS } from '../contracts/imports-contract';
import { QueryImportHistoryDto } from './dto/query-import-history.dto';
import { QueryImportOriginDto } from './dto/query-import-origin.dto';
import {
  BULK_UPLOADS_READ_PERMISSION,
  IMPORT_LOCK_WRITE_PERMISSIONS,
  ImportHistoryService,
} from './import-history.service';

/**
 * `GET store/imports/history` (§2.6, §14.7): the one history of the store.
 *
 * Registered BEFORE `ImportsController`, whose `GET :public_id` would take
 * «history» as an id. The decorator lets in whoever holds ANY of these
 * permissions; `ImportHistoryService` then decides what each one sees: the
 * list needs one of the three read permissions and `?active=true` needs
 * `store:imports:use` or the write permission of a type an import can block.
 */
@Controller('store/imports')
@UseGuards(PermissionsGuard)
export class ImportHistoryController {
  constructor(
    private readonly history: ImportHistoryService,
    private readonly responseService: ResponseService,
  ) {}

  @ApiOperation({
    summary:
      'Historial de importaciones y cargas de la tienda; con active=true, solo lo que se está cargando ahora',
  })
  @Get('history')
  @Permissions(
    IMPORT_PERMISSIONS.use,
    IMPORT_PERMISSIONS.read,
    BULK_UPLOADS_READ_PERMISSION,
    ...IMPORT_LOCK_WRITE_PERMISSIONS,
  )
  async list(@Query() query: QueryImportHistoryDto) {
    if (query.active === 'true') {
      return this.responseService.success(await this.history.active(), 'Importaciones en curso');
    }
    const { data, total, page, limit, stats } = await this.history.list(query);
    return this.responseService.paginated(data, total, page, limit, 'Historial de importaciones', undefined, {
      stats,
    });
  }

  @ApiOperation({ summary: 'Importación que creó un producto o cliente; null si no vino de una' })
  @Get('origin')
  @Permissions(IMPORT_PERMISSIONS.read)
  async origin(@Query() query: QueryImportOriginDto) {
    return this.responseService.success(
      await this.history.originOf(query.entity, query.entity_id),
      'Origen del registro',
    );
  }
}
