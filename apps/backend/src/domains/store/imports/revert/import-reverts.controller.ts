import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  Min,
} from 'class-validator';
import type { Response } from 'express';
import { sendXlsxReport } from '@common/reports/report-response.util';
import { ResponseService } from '@common/responses/response.service';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import {
  IMPORT_PERMISSIONS,
  IMPORT_REVERT_DEPENDENCIES,
  type ImportRevertNode,
} from '../contracts/imports-contract';
import {
  ImportRevertService,
  type ImportRevertFile,
  type ImportRevertRequest,
  type ImportRevertRetry,
  type ImportRevertScopeKind,
} from './import-revert.service';
import { AgentImportGuard } from '../vex/agent-import.guard';

const SCOPES: readonly ImportRevertScopeKind[] = ['all', 'modules', 'items'];
const NODES = Object.keys(IMPORT_REVERT_DEPENDENCIES) as ImportRevertNode[];
const RETRIES: readonly ImportRevertRetry[] = ['blocked', 'failed'];
/** «Por filas» selects at most what the result table shows (10 000 rows). */
const MAX_ITEMS = 10_000;

/** What the undo dialog sends (§9.5 «Alcance»). */
export class ImportRevertRequestDto implements ImportRevertRequest {
  @ApiProperty({ enum: SCOPES, description: 'Todo, por módulo o por filas' })
  @IsIn(SCOPES)
  scope!: ImportRevertScopeKind;

  @ApiPropertyOptional({ enum: NODES, isArray: true, description: 'Módulos elegidos (scope = modules)' })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(NODES.length)
  @IsIn(NODES, { each: true })
  modules?: ImportRevertNode[];

  @ApiPropertyOptional({ type: [Number], description: 'Filas elegidas (scope = items); se expanden a su grupo' })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_ITEMS)
  @Type(() => Number)
  @IsInt({ each: true })
  @Min(1, { each: true })
  item_ids?: number[];

  @ApiPropertyOptional({ description: '«Deshacer también» los dependientes blandos (D17)' })
  @IsOptional()
  @IsBoolean()
  include_soft?: boolean;

  @ApiPropertyOptional({ enum: RETRIES, description: 'Reintentar solo los bloqueados o los fallidos' })
  @IsOptional()
  @IsIn(RETRIES)
  retry?: ImportRevertRetry;
}

/** «Solicitar aprobación»: the same scope of the dialog; without it, everything. */
export class ImportRevertApprovalRequestDto extends PartialType(ImportRevertRequestDto) {}

/**
 * Undo of an import (§9.5, §11.1). `store:imports:revert` at the door; the
 * service then requires the «Deshacer» permission of every module of the
 * expanded scope and, for a run someone else started, `store:imports:read`.
 * A run of another store answers 404.
 */
@Controller('store/imports')
@UseGuards(PermissionsGuard)
export class ImportRevertsController {
  constructor(
    private readonly reverts: ImportRevertService,
    private readonly responseService: ResponseService,
  ) {}

  @ApiOperation({ summary: 'Vista previa del deshacer: qué se deshará, qué queda bloqueado y por qué (§9.5)' })
  @Post(':public_id/revert/preview')
  @AgentImportGuard('importer_only')
  @HttpCode(HttpStatus.OK)
  @Permissions(IMPORT_PERMISSIONS.revert)
  async preview(@Param('public_id') publicId: string, @Body() dto: ImportRevertRequestDto) {
    const { preview, summary } = await this.reverts.preview(publicId, dto);
    return this.responseService.success(preview, summary);
  }

  @ApiOperation({ summary: 'Descargar todos los bloqueados de lo elegido, con su motivo (XLSX, solo lectura)' })
  @Post(':public_id/revert/blocked')
  @AgentImportGuard('importer_only')
  @HttpCode(HttpStatus.OK)
  @Permissions(IMPORT_PERMISSIONS.revert)
  async blocked(@Param('public_id') publicId: string, @Body() dto: ImportRevertRequestDto, @Res() res: Response): Promise<void> {
    this.send(res, await this.reverts.blockedFile(publicId, dto));
  }

  @ApiOperation({ summary: 'Deshacer una importación (en segundo plano, dentro de la ventana de 7 días)' })
  @Post(':public_id/revert')
  @AgentImportGuard('importer_only')
  @HttpCode(HttpStatus.ACCEPTED)
  @Permissions(IMPORT_PERMISSIONS.revert)
  async start(@Param('public_id') publicId: string, @Body() dto: ImportRevertRequestDto) {
    return this.responseService.success(await this.reverts.start(publicId, dto), 'Deshaciendo la importación');
  }

  @ApiOperation({ summary: 'Solicitar aprobación de la reversión de ajustes de inventario (SP21)' })
  @Post(':public_id/revert/approval')
  @AgentImportGuard('importer_only')
  @HttpCode(HttpStatus.OK)
  @Permissions(IMPORT_PERMISSIONS.revert)
  async requestApproval(@Param('public_id') publicId: string, @Body() dto?: ImportRevertApprovalRequestDto) {
    const counts = await this.reverts.requestApproval(publicId, { ...dto, scope: dto?.scope ?? 'all' });
    return this.responseService.success(
      counts,
      counts.required === 0 ? 'Esta reversión no necesita aprobación' : 'Solicitud de aprobación enviada',
    );
  }

  @ApiOperation({ summary: 'El último deshacer de la importación, de cualquier persona; `null` si no hay' })
  @Get(':public_id/reverts/latest')
  @Permissions(IMPORT_PERMISSIONS.revert, IMPORT_PERMISSIONS.read, IMPORT_PERMISSIONS.use)
  async latest(@Param('public_id') publicId: string) {
    return this.responseService.success(await this.reverts.latest(publicId));
  }

  @ApiOperation({ summary: 'Descargar los bloqueados como los dejó el último deshacer (XLSX), también vencido el plazo' })
  @Get(':public_id/reverts/latest/blocked')
  @Permissions(IMPORT_PERMISSIONS.revert)
  async latestBlocked(@Param('public_id') publicId: string, @Res() res: Response): Promise<void> {
    this.send(res, await this.reverts.latestBlockedFile(publicId));
  }

  @ApiOperation({ summary: 'Estado de un deshacer' })
  @Get(':public_id/reverts/:revert_public_id')
  @Permissions(IMPORT_PERMISSIONS.revert, IMPORT_PERMISSIONS.read, IMPORT_PERMISSIONS.use)
  async status(@Param('public_id') publicId: string, @Param('revert_public_id') revertPublicId: string) {
    return this.responseService.success(await this.reverts.status(publicId, revertPublicId));
  }

  private send(res: Response, file: ImportRevertFile): void {
    sendXlsxReport(res, file.buffer, file.filename);
  }
}
