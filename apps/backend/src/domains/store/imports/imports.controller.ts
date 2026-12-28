import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Optional,
  Param,
  Patch,
  Post,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiOperation } from '@nestjs/swagger';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { ResponseService } from '@common/responses/response.service';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { assertImportMovementOn, assertImportTargetOn, assertImportVexOn } from './common/import-scope';
import { IMPORT_LIMITS } from './contracts/import-decisions';
import {
  IMPORT_PERMISSIONS,
  IMPORT_TARGET_MOVEMENTS,
  importCanLoad,
  type ImportTargetKey,
} from './contracts/imports-contract';
import { CreateImportRunDto } from './dto/create-import-run.dto';
import {
  AddRowsDto,
  BulkRowsDto,
  ConfirmImportRunDto,
  CreateManualTableDto,
  DecideDto,
  EditRowDto,
  ExcludePagesDto,
  ExcludeRowsByErrorDto,
  ImportRowsQueryDto,
  ImportSmallUploadDto,
  ImportUploadUrlDto,
  ImportVexAttachmentDto,
  MoveTableDto,
  RevisionDto,
  SetColumnDto,
  SetExistingChoiceDto,
  SetExistingChoicesDto,
  SetHeaderDto,
  SetLayoutDto,
  SetMovementDto,
  RelationPreviewQueryDto,
  SetRelationDto,
} from './dto/import-staging.dto';
import { ImportSourceRemoveService } from './ingest/import-source-remove.service';
import { ImportRunsService } from './runs/import-runs.service';
import {
  ImportRunControlService,
  type ImportApprovalCheck,
  type ImportRunCancelOutcome,
} from './runs/import-run-control.service';
import { ImportRunAccessService } from './staging/import-run-access.service';
import { ImportRunLifecycleService } from './staging/import-run-lifecycle.service';
import { ImportRunViewService } from './staging/import-run-view.service';
import { ImportStagingService } from './staging/import-staging.service';
import { ImportSplitService } from './split/import-split.service';
import { AgentCaller, type ImportAgentCaller } from './vex/agent-caller';
import { AgentImportGuard } from './vex/agent-import.guard';
import { ImportVexEligibility } from './vex/import-vex-eligibility';

const ID = /^\d{1,18}$/;

/** Opaque numeric ids of tables, decisions and sources: anything else is a 404. */
function bigId(value: string): bigint {
  if (!ID.test(value ?? '')) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_FOUND);
  return BigInt(value);
}

function intId(value: string): number {
  if (!/^\d{1,9}$/.test(value ?? '')) throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND);
  return Number(value);
}

/** Optional `?revision=`: the version of the preview the person was looking at. */
function optionalRevision(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d{1,9}$/.test(value)) {
    throw new VendixHttpException(ErrorCodes.SYS_VALIDATION_001, 'La revisión no es válida.');
  }
  return Number(value);
}

/** Response message of «Descartar» per outcome (§13.3). */
const IMPORT_CANCEL_MESSAGES: Record<ImportRunCancelOutcome, string> = {
  moved: 'Importación cancelada',
  stopped: 'La carga se detuvo; lo aplicado se conserva',
  requested: 'La carga se detendrá al terminar la página en curso',
  noop: 'Importación cancelada',
};

/** Response message of «Revisar aprobaciones» (§14.4). */
const IMPORT_APPROVAL_CHECK_MESSAGES: Record<ImportApprovalCheck, string> = {
  resumed: 'La carga sigue',
  waiting: 'Todavía faltan aprobaciones',
  checking: 'Estamos revisando las aprobaciones',
};

/**
 * Universal importer — run endpoints (odd/tasks/importador-universal.md §2.1,
 * §5, §7, §7.6, §11.1). The store comes from the context; a run is addressed
 * only by its `public_id`.
 *
 * Permissions: every mutation requires `store:imports:use` AND being the
 * author of the run (others: 403 `IMPORT_RUN_AUTHOR_ONLY`; another store or a
 * run nobody may see: 404). Reads accept `use` or `read`; the service shows a
 * run to its author or to holders of `store:imports:read`.
 *
 * D20: none of these routes calls the AI; every preview change works with
 * the AI off.
 */
@Controller('store/imports')
@UseGuards(PermissionsGuard)
export class ImportsController {
  constructor(
    private readonly runs: ImportRunsService,
    private readonly responseService: ResponseService,
    private readonly access: ImportRunAccessService,
    private readonly views: ImportRunViewService,
    private readonly staging: ImportStagingService,
    private readonly lifecycle: ImportRunLifecycleService,
    private readonly control: ImportRunControlService,
    private readonly sourceRemoval: ImportSourceRemoveService,
    @Optional() private readonly split?: ImportSplitService,
    /** u5-12a: what an assistant may confirm from the chat (absent in unit specs). */
    @Optional() private readonly eligibility?: ImportVexEligibility,
  ) {}

  /** The rule of the assistants; without it wired, none of them loads. */
  private vexRule(): ImportVexEligibility {
    if (!this.eligibility) throw new VendixHttpException(ErrorCodes.IMPORT_INFRA_UNAVAILABLE);
    return this.eligibility;
  }

  // ─── Run ────────────────────────────────────────────────────────────────

  /**
   * SP33: an organization run writes in warehouses of every store, so only its
   * own target opens it, and only for who may adjust the organization's stock.
   */
  private assertOrganizationScope(module: ImportTargetKey): void {
    if (module !== 'org_inventory_adjustments') {
      throw new VendixHttpException(ErrorCodes.SYS_VALIDATION_001, 'Este módulo solo se importa en una tienda.');
    }
    const granted = this.access.context().permissions ?? [];
    if (!IMPORT_TARGET_MOVEMENTS[module].some((movement) => importCanLoad(module, movement, granted))) {
      throw new VendixHttpException(ErrorCodes.SYS_FORBIDDEN_001, 'No tienes permiso para ajustar el inventario de la organización.');
    }
  }

  @ApiOperation({ summary: 'Crear una importación' })
  @Post()
  @AgentImportGuard('chat')
  @Permissions(IMPORT_PERMISSIONS.use)
  async create(@Body() dto: CreateImportRunDto) {
    if (dto.context?.module) assertImportTargetOn(dto.context.module);
    if (dto.context?.movement) assertImportMovementOn(dto.context.movement);
    const organization = dto.context?.scope === 'organization';
    if (organization && dto.context) this.assertOrganizationScope(dto.context.module);
    const view = await this.runs.create({
      context: dto.context
        ? {
            module: dto.context.module,
            movement: dto.context.movement,
            ...(organization ? { scope: 'organization' as const } : {}),
          }
        : undefined,
      origin: 'ui',
    });
    return this.responseService.success(view, 'Importación creada');
  }

  @ApiOperation({ summary: 'Estado y vista previa de una importación (ImportRunView v2)' })
  @Get(':public_id')
  @Permissions(IMPORT_PERMISSIONS.use, IMPORT_PERMISSIONS.read)
  async get(@Param('public_id') publicId: string) {
    return this.responseService.success(await this.staging.open(await this.access.visible(publicId)));
  }

  @ApiOperation({
    summary:
      'Descartar una importación: inmediata antes de la carga; en carga para al final de la página (§13.3)',
  })
  @Post(':public_id/cancel')
  @AgentImportGuard('chat')
  @HttpCode(HttpStatus.OK)
  @Permissions(IMPORT_PERMISSIONS.use)
  async cancel(@Param('public_id') publicId: string) {
    const run = await this.access.authored(publicId);
    const outcome = await this.control.cancel(publicId);
    return this.responseService.success(
      await this.views.view(await this.access.reload(run)),
      IMPORT_CANCEL_MESSAGES[outcome],
    );
  }

  @ApiOperation({ summary: 'Reintentar filas con error: crea un run hijo con esas filas (§13.5)' })
  @Post(':public_id/retry-errors')
  @AgentImportGuard('importer_only')
  @HttpCode(HttpStatus.OK)
  @Permissions(IMPORT_PERMISSIONS.use)
  async retryErrors(@Param('public_id') publicId: string) {
    await this.lifecycle.assertRetryInScope(publicId);
    const child = await this.control.retryErrors(publicId);
    await this.staging.reviewRetried(child.public_id);
    return this.responseService.success(child, 'Importación de reintento creada');
  }

  @ApiOperation({ summary: 'Confirmar la importación (congela la revisión)' })
  @Post(':public_id/confirm')
  @AgentImportGuard('chat')
  @HttpCode(HttpStatus.OK)
  @Permissions(IMPORT_PERMISSIONS.use)
  async confirm(
    @Param('public_id') publicId: string,
    @Body() dto: ConfirmImportRunDto,
    @AgentCaller() caller?: ImportAgentCaller | null,
  ) {
    if (caller) {
      return this.responseService.success(await this.vexRule().confirm(publicId, dto, caller), 'Importación confirmada');
    }
    // Part 2 of «Dividir»: resolving its relations again moved the revision the person confirms.
    const revision = await this.split?.assertConfirmOrder(publicId, dto?.revision);
    return this.responseService.success(
      await this.lifecycle.confirm(publicId, revision === undefined ? dto : { ...dto, revision }),
      'Importación confirmada',
    );
  }

  @ApiOperation({ summary: 'Guardar el borrador 2 días más (una vez)' })
  @Post(':public_id/extend')
  @AgentImportGuard('importer_only')
  @HttpCode(HttpStatus.OK)
  @Permissions(IMPORT_PERMISSIONS.use)
  async extend(@Param('public_id') publicId: string) {
    return this.responseService.success(await this.lifecycle.extend(publicId), 'Borrador extendido');
  }

  @ApiOperation({ summary: 'Continuar una carga parcial' })
  @Post(':public_id/continue')
  @AgentImportGuard('importer_only')
  @HttpCode(HttpStatus.OK)
  @Permissions(IMPORT_PERMISSIONS.use)
  async continue(@Param('public_id') publicId: string) {
    return this.responseService.success(await this.lifecycle.continuePartial(publicId), 'Carga reanudada');
  }

  @ApiOperation({ summary: 'Excluir los ajustes que esperan aprobación y seguir la carga (§14.4)' })
  @Post(':public_id/exclude-adjustments')
  @AgentImportGuard('importer_only')
  @HttpCode(HttpStatus.OK)
  @Permissions(IMPORT_PERMISSIONS.use)
  async excludeAdjustments(@Param('public_id') publicId: string, @Body() dto: RevisionDto) {
    await this.lifecycle.assertCanResume(publicId);
    return this.responseService.success(
      await this.control.excludeAdjustments(publicId, dto.revision),
      'La carga sigue sin los ajustes',
    );
  }

  @ApiOperation({ summary: 'Volver a consultar las aprobaciones que espera la carga (§14.4)' })
  @Post(':public_id/check-approvals')
  @AgentImportGuard('importer_only')
  @HttpCode(HttpStatus.OK)
  @Permissions(IMPORT_PERMISSIONS.use)
  async checkApprovals(@Param('public_id') publicId: string) {
    await this.lifecycle.assertCanResume(publicId);
    const outcome = await this.control.checkApprovals(publicId);
    return this.responseService.success({ outcome }, IMPORT_APPROVAL_CHECK_MESSAGES[outcome]);
  }

  @ApiOperation({ summary: 'Analizar (o reintentar el análisis de) los archivos de la importación' })
  @Post(':public_id/analyze')
  @AgentImportGuard('importer_only')
  @HttpCode(HttpStatus.OK)
  @Permissions(IMPORT_PERMISSIONS.use)
  async analyze(@Param('public_id') publicId: string, @Body() dto: RevisionDto) {
    await this.split?.assertAnalyzeRowLimit(publicId);
    return this.responseService.success(await this.lifecycle.analyze(publicId, dto), 'Análisis en curso');
  }

  // ─── Sources (u1-03 ingest) ─────────────────────────────────────────────

  @ApiOperation({ summary: 'Enlace de subida directa para un archivo de más de 5 MB' })
  @Post(':public_id/upload-url')
  @AgentImportGuard('importer_only')
  @HttpCode(HttpStatus.OK)
  @Permissions(IMPORT_PERMISSIONS.use)
  async uploadUrl(@Param('public_id') publicId: string, @Body() dto: ImportUploadUrlDto) {
    await this.split?.assertFilesEditable(publicId);
    return this.responseService.success(await this.lifecycle.uploadUrl(publicId, dto));
  }

  @ApiOperation({ summary: 'Subir un archivo de hasta 5 MB' })
  @Post(':public_id/sources')
  @AgentImportGuard('importer_only')
  @Permissions(IMPORT_PERMISSIONS.use)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: IMPORT_LIMITS.presignedUploadAboveBytes, files: 1 } }))
  async uploadSmall(
    @Param('public_id') publicId: string,
    @UploadedFile() file: { buffer: Buffer; mimetype: string; originalname: string } | undefined,
    @Body() dto: ImportSmallUploadDto,
  ) {
    await this.split?.assertFilesEditable(publicId);
    return this.responseService.success(await this.lifecycle.uploadSmall(publicId, file, dto), 'Archivo agregado');
  }

  @ApiOperation({ summary: 'Agregar un adjunto del chat de Vex a la importación' })
  @Post(':public_id/sources/vex-attachment')
  @AgentImportGuard('importer_only')
  @Permissions(IMPORT_PERMISSIONS.use)
  async attachVex(@Param('public_id') publicId: string, @Body() dto: ImportVexAttachmentDto) {
    assertImportVexOn();
    await this.split?.assertFilesEditable(publicId);
    return this.responseService.success(await this.lifecycle.attachVex(publicId, dto), 'Archivo agregado');
  }

  @ApiOperation({ summary: 'Quitar un archivo de una importación sin confirmar (con dos o más archivos)' })
  @Delete(':public_id/sources/:source_id')
  @AgentImportGuard('importer_only')
  @Permissions(IMPORT_PERMISSIONS.use)
  async removeSource(
    @Param('public_id') publicId: string,
    @Param('source_id') sourceId: string,
    @Query('revision') revision?: string,
  ) {
    const run = await this.access.authored(publicId);
    await this.split?.assertFilesEditable(publicId);
    const removed = await this.sourceRemoval.remove(run, intId(sourceId), optionalRevision(revision));
    return this.responseService.success(
      await this.staging.refreshStockSheets(publicId, removed.revision),
      'Archivo quitado',
    );
  }

  @ApiOperation({ summary: 'Excluir páginas de un documento' })
  @Post(':public_id/sources/:source_id/pages/exclude')
  @AgentImportGuard('importer_only')
  @HttpCode(HttpStatus.OK)
  @Permissions(IMPORT_PERMISSIONS.use)
  async excludePages(@Param('public_id') publicId: string, @Param('source_id') sourceId: string, @Body() dto: ExcludePagesDto) {
    return this.responseService.success(await this.staging.excludePages(publicId, intId(sourceId), dto));
  }

  // ─── Tables ─────────────────────────────────────────────────────────────

  @ApiOperation({ summary: 'Escribir una tabla a mano' })
  @Post(':public_id/tables')
  @AgentImportGuard('importer_only')
  @Permissions(IMPORT_PERMISSIONS.use)
  async createManualTable(@Param('public_id') publicId: string, @Body() dto: CreateManualTableDto) {
    return this.responseService.success(await this.staging.createManualTable(publicId, dto), 'Tabla creada');
  }

  @ApiOperation({ summary: 'Página de filas de una tabla (200 por página)' })
  @Get(':public_id/tables/:table_id/rows')
  @Permissions(IMPORT_PERMISSIONS.use, IMPORT_PERMISSIONS.read)
  async rows(@Param('public_id') publicId: string, @Param('table_id') tableId: string, @Query() query: ImportRowsQueryDto) {
    const run = await this.access.visible(publicId);
    return this.responseService.success(await this.views.rowsPage(run, bigId(tableId), query));
  }

  @ApiOperation({ summary: 'Tarjetas de decisión del run (id, opciones, estado)' })
  @Get(':public_id/decisions')
  @Permissions(IMPORT_PERMISSIONS.use, IMPORT_PERMISSIONS.read)
  async decisions(@Param('public_id') publicId: string) {
    const run = await this.access.visible(publicId);
    return this.responseService.success(await this.views.decisionsOf(run));
  }

  @ApiOperation({ summary: 'Columnas de una tabla con 3 ejemplos' })
  @Get(':public_id/tables/:table_id/columns')
  @Permissions(IMPORT_PERMISSIONS.use, IMPORT_PERMISSIONS.read)
  async columns(@Param('public_id') publicId: string, @Param('table_id') tableId: string) {
    const run = await this.access.visible(publicId);
    return this.responseService.success(await this.views.columns(run, bigId(tableId)));
  }

  @ApiOperation({ summary: 'Cuántos valores de una columna coinciden con otro módulo, sin guardar la relación' })
  @Get(':public_id/tables/:table_id/relation-preview')
  @Permissions(IMPORT_PERMISSIONS.use, IMPORT_PERMISSIONS.read)
  async relationPreview(@Param('public_id') publicId: string, @Param('table_id') tableId: string, @Query() query: RelationPreviewQueryDto) {
    const run = await this.access.visible(publicId);
    return this.responseService.success(await this.views.relationPreview(run, bigId(tableId), query));
  }

  @ApiOperation({ summary: 'Cambiar el módulo de una tabla (o no importarla)' })
  @Patch(':public_id/tables/:table_id/target')
  @AgentImportGuard('importer_only')
  @Permissions(IMPORT_PERMISSIONS.use)
  async moveTable(@Param('public_id') publicId: string, @Param('table_id') tableId: string, @Body() dto: MoveTableDto) {
    return this.responseService.success(await this.staging.moveTable(publicId, bigId(tableId), dto));
  }

  @ApiOperation({ summary: 'Elegir qué hacer con una tabla (tipo de movimiento)' })
  @Patch(':public_id/tables/:table_id/movement')
  @AgentImportGuard('importer_only')
  @Permissions(IMPORT_PERMISSIONS.use)
  async setMovement(@Param('public_id') publicId: string, @Param('table_id') tableId: string, @Body() dto: SetMovementDto) {
    return this.responseService.success(await this.staging.setMovement(publicId, bigId(tableId), dto));
  }

  @ApiOperation({ summary: 'Asignar una columna a un campo' })
  @Patch(':public_id/tables/:table_id/columns/:column')
  @AgentImportGuard('importer_only')
  @Permissions(IMPORT_PERMISSIONS.use)
  async setColumn(
    @Param('public_id') publicId: string,
    @Param('table_id') tableId: string,
    @Param('column') column: string,
    @Body() dto: SetColumnDto,
  ) {
    return this.responseService.success(await this.staging.setColumn(publicId, bigId(tableId), column, dto));
  }

  @ApiOperation({ summary: 'Fijar o quitar la relación de una columna' })
  @Patch(':public_id/tables/:table_id/relation')
  @AgentImportGuard('importer_only')
  @Permissions(IMPORT_PERMISSIONS.use)
  async setRelation(@Param('public_id') publicId: string, @Param('table_id') tableId: string, @Body() dto: SetRelationDto) {
    return this.responseService.success(await this.staging.setRelation(publicId, bigId(tableId), dto));
  }

  @ApiOperation({ summary: 'Arreglar la forma de una tabla (encabezado, unir, separar, quitar filas, formato)' })
  @Patch(':public_id/tables/:table_id/layout')
  @AgentImportGuard('importer_only')
  @Permissions(IMPORT_PERMISSIONS.use)
  async setLayout(@Param('public_id') publicId: string, @Param('table_id') tableId: string, @Body() dto: SetLayoutDto) {
    return this.responseService.success(await this.staging.setLayout(publicId, bigId(tableId), dto));
  }

  @ApiOperation({ summary: 'Datos del documento (proveedor, NIT, número, fecha, total)' })
  @Patch(':public_id/tables/:table_id/header')
  @AgentImportGuard('importer_only')
  @Permissions(IMPORT_PERMISSIONS.use)
  async setHeader(@Param('public_id') publicId: string, @Param('table_id') tableId: string, @Body() dto: SetHeaderDto) {
    return this.responseService.success(await this.staging.setHeader(publicId, bigId(tableId), dto));
  }

  // ─── Rows ───────────────────────────────────────────────────────────────

  @ApiOperation({ summary: 'Agregar filas vacías' })
  @Post(':public_id/tables/:table_id/rows')
  @AgentImportGuard('importer_only')
  @Permissions(IMPORT_PERMISSIONS.use)
  async addRows(@Param('public_id') publicId: string, @Param('table_id') tableId: string, @Body() dto: AddRowsDto) {
    return this.responseService.success(await this.staging.addRows(publicId, bigId(tableId), dto));
  }

  @ApiOperation({ summary: 'Excluir las filas con un motivo' })
  @Post(':public_id/tables/:table_id/rows/exclude')
  @AgentImportGuard('importer_only')
  @HttpCode(HttpStatus.OK)
  @Permissions(IMPORT_PERMISSIONS.use)
  async excludeByError(@Param('public_id') publicId: string, @Param('table_id') tableId: string, @Body() dto: ExcludeRowsByErrorDto) {
    return this.responseService.success(await this.staging.excludeByError(publicId, bigId(tableId), dto));
  }

  @ApiOperation({ summary: 'Mismo valor o excluir las filas con un motivo' })
  @Patch(':public_id/tables/:table_id/rows/bulk')
  @AgentImportGuard('importer_only')
  @Permissions(IMPORT_PERMISSIONS.use)
  async bulk(@Param('public_id') publicId: string, @Param('table_id') tableId: string, @Body() dto: BulkRowsDto) {
    return this.responseService.success(await this.staging.bulk(publicId, bigId(tableId), dto));
  }

  @ApiOperation({ summary: 'Elegir qué hacer con todos los repetidos de una tabla' })
  @Patch(':public_id/tables/:table_id/rows/existing-choice')
  @AgentImportGuard('importer_only')
  @Permissions(IMPORT_PERMISSIONS.use)
  async setExistingChoices(
    @Param('public_id') publicId: string,
    @Param('table_id') tableId: string,
    @Body() dto: SetExistingChoicesDto,
  ) {
    return this.responseService.success(await this.staging.setExistingChoices(publicId, bigId(tableId), dto));
  }

  @ApiOperation({ summary: 'Elegir qué hacer con una fila repetida' })
  @Patch(':public_id/tables/:table_id/rows/:row_ref/existing-choice')
  @AgentImportGuard('importer_only')
  @Permissions(IMPORT_PERMISSIONS.use)
  async setExistingChoice(
    @Param('public_id') publicId: string,
    @Param('table_id') tableId: string,
    @Param('row_ref') rowRef: string,
    @Body() dto: SetExistingChoiceDto,
  ) {
    return this.responseService.success(await this.staging.setExistingChoice(publicId, bigId(tableId), rowRef, dto));
  }

  @ApiOperation({ summary: 'Editar celdas de una fila' })
  @Patch(':public_id/tables/:table_id/rows/:row_ref')
  @AgentImportGuard('importer_only')
  @Permissions(IMPORT_PERMISSIONS.use)
  async editRow(
    @Param('public_id') publicId: string,
    @Param('table_id') tableId: string,
    @Param('row_ref') rowRef: string,
    @Body() dto: EditRowDto,
  ) {
    return this.responseService.success(await this.staging.editRow(publicId, bigId(tableId), rowRef, dto));
  }

  @ApiOperation({ summary: 'Excluir una fila' })
  @Post(':public_id/tables/:table_id/rows/:row_ref/exclude')
  @AgentImportGuard('importer_only')
  @HttpCode(HttpStatus.OK)
  @Permissions(IMPORT_PERMISSIONS.use)
  async excludeRow(
    @Param('public_id') publicId: string,
    @Param('table_id') tableId: string,
    @Param('row_ref') rowRef: string,
    @Body() dto: RevisionDto,
  ) {
    return this.responseService.success(await this.staging.setRowExcluded(publicId, bigId(tableId), rowRef, dto.revision, true));
  }

  @ApiOperation({ summary: 'Volver a incluir una fila' })
  @Post(':public_id/tables/:table_id/rows/:row_ref/include')
  @AgentImportGuard('importer_only')
  @HttpCode(HttpStatus.OK)
  @Permissions(IMPORT_PERMISSIONS.use)
  async includeRow(
    @Param('public_id') publicId: string,
    @Param('table_id') tableId: string,
    @Param('row_ref') rowRef: string,
    @Body() dto: RevisionDto,
  ) {
    return this.responseService.success(await this.staging.setRowExcluded(publicId, bigId(tableId), rowRef, dto.revision, false));
  }

  @ApiOperation({ summary: 'Quitar una fila de una tabla escrita a mano' })
  @Delete(':public_id/tables/:table_id/rows/:row_ref')
  @AgentImportGuard('importer_only')
  @Permissions(IMPORT_PERMISSIONS.use)
  async deleteRow(
    @Param('public_id') publicId: string,
    @Param('table_id') tableId: string,
    @Param('row_ref') rowRef: string,
    @Query() query: RevisionDto,
  ) {
    return this.responseService.success(await this.staging.deleteRow(publicId, bigId(tableId), rowRef, query.revision));
  }

  // ─── Decisions ──────────────────────────────────────────────────────────

  @ApiOperation({ summary: 'Responder una tarjeta de decisión' })
  @Patch(':public_id/decisions/:decision_id')
  @AgentImportGuard('chat')
  @Permissions(IMPORT_PERMISSIONS.use)
  async decide(
    @Param('public_id') publicId: string,
    @Param('decision_id') decisionId: string,
    @Body() dto: DecideDto,
    @AgentCaller() caller?: ImportAgentCaller | null,
  ) {
    if (caller) await this.vexRule().assertAnswer(publicId, bigId(decisionId).toString(), dto.value, caller);
    return this.responseService.success(await this.staging.decide(publicId, bigId(decisionId), dto));
  }
}
