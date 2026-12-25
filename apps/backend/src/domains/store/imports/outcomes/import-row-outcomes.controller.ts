import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { IMPORT_PERMISSIONS } from '../contracts/imports-contract';
import { ImportRunAccessService } from '../staging/import-run-access.service';
import { QueryImportOutcomesDto } from './dto/query-import-outcomes.dto';
import { ImportRowOutcomesService } from './import-row-outcomes.service';

/**
 * `GET store/imports/:public_id/outcomes` (§18.1, u6-21): what happened to
 * each row of the file. Same visibility as the run: its author, or whoever
 * holds `store:imports:read`; anyone else gets 404.
 */
@Controller('store/imports')
@UseGuards(PermissionsGuard)
export class ImportRowOutcomesController {
  constructor(
    private readonly access: ImportRunAccessService,
    private readonly outcomes: ImportRowOutcomesService,
    private readonly responseService: ResponseService,
  ) {}

  @ApiOperation({ summary: 'Resultado de cada fila del archivo, por tabla y resultado' })
  @Get(':public_id/outcomes')
  @Permissions(IMPORT_PERMISSIONS.use, IMPORT_PERMISSIONS.read)
  async list(@Param('public_id') publicId: string, @Query() query: QueryImportOutcomesDto) {
    const run = await this.access.visible(publicId);
    const { data, total, page, limit } = await this.outcomes.page(run, query);
    return this.responseService.paginated(data, total, page, limit, 'Resultado de las filas');
  }
}
