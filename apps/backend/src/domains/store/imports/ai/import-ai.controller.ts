import { Body, Controller, HttpCode, HttpStatus, Param, Post, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  Min,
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
import { ImportRunAccessService } from '../staging/import-run-access.service';
import { AiConsentService } from './ai-consent.service';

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
  ) {}

  @Post(':public_id/ai-read')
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
}
