import { Body, Controller, HttpCode, HttpStatus, Param, Post, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  Min,
  ValidateNested,
} from 'class-validator';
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
    });
    return this.responseService.success(
      result,
      dto.mode === 'skip' ? 'Seguimos sin IA' : 'Lectura con IA en curso',
    );
  }
}
