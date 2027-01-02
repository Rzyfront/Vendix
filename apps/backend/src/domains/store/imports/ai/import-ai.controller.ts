import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { assertImportAiReadOn } from '../common/import-scope';
import { IMPORT_LIMITS } from '../contracts/import-decisions';
import {
  IMPORT_AI_READ_MODES,
  IMPORT_PERMISSIONS,
  type AiReadMode,
} from '../contracts/imports-contract';
import { AiPauseService } from '../analysis/ai-pause.service';
import { PageRereadService } from '../extract/document/page-reread.service';
import { ImportRunAccessService } from '../staging/import-run-access.service';
import { AiConsentService } from './ai-consent.service';
import { AgentImportGuard } from '../vex/agent-import.guard';

export class AiReadRangeDto {
  @ApiProperty({ minimum: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  source_id: number;

  @ApiProperty({ minimum: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  from: number;

  @ApiProperty({ minimum: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  to: number;
}

/** `POST store/imports/:public_id/ai-read` (§7.2 E2e). */
export class AiReadDto {
  @ApiProperty({ enum: IMPORT_AI_READ_MODES })
  @IsIn([...IMPORT_AI_READ_MODES])
  mode: AiReadMode;

  @ApiPropertyOptional({ type: [AiReadRangeDto] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(IMPORT_LIMITS.maxPagesTotal)
  @ValidateNested({ each: true })
  @Type(() => AiReadRangeDto)
  ranges?: AiReadRangeDto[];

  @ApiProperty({ minimum: 0 })
  @Type(() => Number)
  @IsInt()
  @Min(0)
  revision: number;

  /** `read_at_reset` («Leer cuando vuelva tu saldo», §8.4): only with the balance at 0. */
  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  at_reset?: boolean;
}

/** `POST store/imports/:public_id/ai-resume` (§8.5.1). */
export class AiResumeDto {
  @ApiProperty({ minimum: 0 })
  @Type(() => Number)
  @IsInt()
  @Min(0)
  revision: number;

  /**
   * `false` (default): «Reanudar ahora» (`resume_now`), only when the store's
   * AI already allows it. `true`: «Reanudar a las <hora>» (`resume_at_reset`).
   */
  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  at_reset?: boolean;
}

export class RereadPageDto {
  @ApiProperty({ minimum: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  source_id: number;

  @ApiProperty({ minimum: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  n: number;
}

/** `GET store/imports/:public_id/edits-lost`: the pages to leave out, or nothing for the ones waiting for the AI. */
export class EditsLostQueryDto {
  @ApiPropertyOptional({ minimum: 1 })
  @ValidateIf((o: EditsLostQueryDto) => o.source_id !== undefined || o.pages !== undefined)
  @Type(() => Number)
  @IsInt()
  @Min(1)
  source_id?: number;

  /** `1,2,5` */
  @ApiPropertyOptional({ type: String })
  @ValidateIf((o: EditsLostQueryDto) => o.source_id !== undefined || o.pages !== undefined)
  @Transform(({ value }) => (typeof value === 'string' ? value.split(',').map(Number) : value))
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(IMPORT_LIMITS.maxPagesTotal)
  @IsInt({ each: true })
  @Min(1, { each: true })
  pages?: number[];
}

/** `POST store/imports/:public_id/pages/reread` (§7.6): `pages` or `selector`, never both. */
export class RereadPagesDto {
  @ApiProperty({ minimum: 0 })
  @Type(() => Number)
  @IsInt()
  @Min(0)
  revision: number;

  /** `false` or absent: what it would cost and replace, without spending. */
  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  confirm_replace?: boolean;

  @ApiPropertyOptional({ type: [RereadPageDto] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(IMPORT_LIMITS.maxPagesTotal)
  @ValidateNested({ each: true })
  @Type(() => RereadPageDto)
  pages?: RereadPageDto[];

  @ApiPropertyOptional({ enum: ['failed_ai', 'improvable'] })
  @IsOptional()
  @IsIn(['failed_ai', 'improvable'])
  selector?: 'failed_ai' | 'improvable';
}

/**
 * AI endpoints of the universal importer (§7.2, §8.4). u4-04 owns `ai-read`;
 * u4-05 adds `ai-resume` and u4-06 the reread here, in that order.
 *
 * The estimate and the live balance travel inside `GET
 * store/imports/:public_id` (`ai_consent`); there is no `ai-estimate`.
 * Mutations: `store:imports:use` AND being the author of the run (§11.1;
 * others 403 `IMPORT_RUN_AUTHOR_ONLY`, another store 404).
 */
@Controller('store/imports')
@UseGuards(PermissionsGuard)
export class ImportAiController {
  constructor(
    private readonly consent: AiConsentService,
    private readonly responseService: ResponseService,
    private readonly access: ImportRunAccessService,
    private readonly pauses: AiPauseService,
    private readonly pages: PageRereadService,
  ) {}

  @Post(':public_id/ai-read')
  @AgentImportGuard('importer_only')
  @HttpCode(HttpStatus.OK)
  @Permissions(IMPORT_PERMISSIONS.use)
  @ApiOperation({ summary: 'Aceptar (todo o por páginas) o saltar la lectura con IA' })
  async aiRead(@Param('public_id') publicId: string, @Body() dto: AiReadDto) {
    // «Seguir sin IA» always works: it reads nothing.
    if (dto.mode !== 'skip') assertImportAiReadOn();
    const result = await this.consent.read(publicId, {
      mode: dto.mode,
      ranges: dto.ranges?.map((r) => ({ source_id: r.source_id, from: r.from, to: r.to })),
      revision: dto.revision,
      at_reset: dto.at_reset === true,
    });
    return this.responseService.success(
      result,
      dto.mode === 'skip'
        ? 'Seguimos sin IA'
        : result.status === 'needs_input'
          ? 'Leeremos cuando vuelva tu saldo de IA'
          : 'Lectura con IA en curso',
    );
  }

  /**
   * u4-05 (§8.5.1): resume a reading paused by `ai_quota`. «Reanudar ahora»
   * moves the run to `analyzing` only when `AiPoolService.check` allows it
   * (a top-up included), else 409 `IMPORT_AI_QUOTA_STILL_PAUSED` with
   * `resets_at`; «Reanudar a las <hora>» schedules one job at the renewal,
   * only when it fits the draft. It reads only the pages still pending.
   */
  @Post(':public_id/ai-resume')
  @AgentImportGuard('importer_only')
  @HttpCode(HttpStatus.OK)
  @Permissions(IMPORT_PERMISSIONS.use)
  @ApiOperation({ summary: 'Reanudar la lectura con IA pausada por saldo' })
  async aiResume(@Param('public_id') publicId: string, @Body() dto: AiResumeDto) {
    assertImportAiReadOn();
    const authored = await this.access.authored(publicId);
    this.access.assertNoEditInFlight(authored);
    const run = await this.pauses.findRun(authored.id);
    if (!run) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_FOUND);
    const result = dto.at_reset
      ? await this.pauses.scheduleAtReset(run, dto.revision)
      : await this.pauses.resumeNow(run, dto.revision);
    return this.responseService.success(
      result,
      dto.at_reset ? 'Reanudaremos la lectura cuando vuelva tu saldo de IA' : 'Lectura con IA reanudada',
    );
  }

  /**
   * u4-06 (§7.6): «Volver a intentar» and «Mejorar con IA», one page or many.
   * Without `confirm_replace` it answers the cost and what would be replaced;
   * with it, the pages are read again.
   */
  @Post(':public_id/pages/reread')
  @AgentImportGuard('importer_only')
  @HttpCode(HttpStatus.OK)
  @Permissions(IMPORT_PERMISSIONS.use)
  @ApiOperation({ summary: 'Volver a leer páginas con IA (en seco o confirmado)' })
  async reread(@Param('public_id') publicId: string, @Body() dto: RereadPagesDto) {
    assertImportAiReadOn();
    const result = await this.pages.reread(publicId, {
      revision: dto.revision,
      confirm_replace: dto.confirm_replace === true,
      ...(dto.pages ? { pages: dto.pages.map((p) => ({ source_id: p.source_id, n: p.n })) } : {}),
      ...(dto.selector ? { selector: dto.selector } : {}),
    });
    return this.responseService.success(
      result,
      dto.confirm_replace ? 'Estamos volviendo a leer las páginas' : 'Esto costaría volver a leer',
    );
  }

  /** u5-41: the corrections «Excluir página» or «Seguir sin IA» would take, to say it before. It changes nothing. */
  @Get(':public_id/edits-lost')
  @Permissions(IMPORT_PERMISSIONS.use)
  @ApiOperation({ summary: 'Correcciones que se perderían al excluir páginas o seguir sin IA' })
  async editsLost(@Param('public_id') publicId: string, @Query() dto: EditsLostQueryDto) {
    const asked = dto.source_id !== undefined && dto.pages ? { source_id: dto.source_id, pages: dto.pages } : undefined;
    return this.responseService.success(await this.pages.editsLost(publicId, asked), 'Correcciones que se perderían');
  }

  /** u4-06 (§7.6, §11.2): one page of the original, for its author or `store:imports:read`. */
  @Get(':public_id/sources/:source_id/pages/:n')
  @Permissions(IMPORT_PERMISSIONS.use, IMPORT_PERMISSIONS.read)
  @ApiOperation({ summary: 'Ver una página del archivo original' })
  async page(
    @Param('public_id') publicId: string,
    @Param('source_id', ParseIntPipe) sourceId: number,
    @Param('n', ParseIntPipe) n: number,
  ) {
    return this.responseService.success(await this.pages.page(publicId, sourceId, n), 'Página del archivo');
  }
}
