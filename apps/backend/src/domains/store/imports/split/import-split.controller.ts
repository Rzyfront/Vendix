import { Controller, HttpCode, HttpStatus, Param, Post, UseGuards } from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import { ResponseService } from '@common/responses/response.service';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { IMPORT_PERMISSIONS } from '../contracts/imports-contract';
import { ImportSplitService } from './import-split.service';
import { AgentImportGuard } from '../vex/agent-import.guard';

/**
 * «Dividir en 2 importaciones» (odd/tasks/importador-universal.md §12.1).
 * Author-only like every run mutation (`store:imports:use` + author; others
 * 403 `IMPORT_RUN_AUTHOR_ONLY`, another store 404). Never calls the AI.
 */
@Controller('store/imports')
@UseGuards(PermissionsGuard)
export class ImportSplitController {
  constructor(
    /** Not `split`: a property with the name of the route would replace its method. */
    private readonly splitter: ImportSplitService,
    private readonly responseService: ResponseService,
  ) {}

  @ApiOperation({ summary: 'Dividir en 2 importaciones (arranca el análisis una sola vez)' })
  @Post(':public_id/split')
  @AgentImportGuard('importer_only')
  @HttpCode(HttpStatus.ACCEPTED)
  @Permissions(IMPORT_PERMISSIONS.use)
  async split(@Param('public_id') publicId: string) {
    return this.responseService.success(
      await this.splitter.requestSplit(publicId),
      'La importación se dividirá en 2 al terminar el análisis',
    );
  }
}
