import { Body, Controller, HttpCode, HttpStatus, Param, Post, UseGuards } from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import { ResponseService } from '@common/responses/response.service';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { IMPORT_PERMISSIONS } from '../contracts/imports-contract';
import { ImportLargeDto } from '../dto/import-staging.dto';
import { ImportYearSplitService } from '../runs/import-year-split.service';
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
    private readonly byPeriods: ImportYearSplitService,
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

  @ApiOperation({ summary: 'Archivo sobre el tope: guardarlo todo para consulta, o cargar sus asientos por periodos (§18.2)' })
  @Post(':public_id/large')
  @AgentImportGuard('importer_only')
  @HttpCode(HttpStatus.OK)
  @Permissions(IMPORT_PERMISSIONS.use)
  async large(@Param('public_id') publicId: string, @Body() dto: ImportLargeDto) {
    return this.responseService.success(
      await this.byPeriods.choose(publicId, dto),
      dto.mode === 'archive' ? 'El archivo se guardará para consulta' : 'Los asientos se cargarán por periodos',
    );
  }

  @ApiOperation({ summary: 'Continuar una carga por periodos desde la parte que se detuvo' })
  @Post(':public_id/periods/continue')
  @AgentImportGuard('importer_only')
  @HttpCode(HttpStatus.OK)
  @Permissions(IMPORT_PERMISSIONS.use)
  async continuePeriods(@Param('public_id') publicId: string) {
    const { part, ...rest } = await this.byPeriods.resume(publicId);
    return this.responseService.success({ part, ...rest }, `La carga sigue desde la parte ${part}`);
  }
}
