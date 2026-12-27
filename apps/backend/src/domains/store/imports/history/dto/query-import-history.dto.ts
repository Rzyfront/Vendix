import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { IMPORT_TARGET_KEYS, type ImportTargetKey } from '../../contracts/imports-contract';

/** «Vía» of a history row (§14.7). */
export const IMPORT_HISTORY_VIAS = ['importer', 'template', 'vex'] as const;
export type ImportHistoryVia = (typeof IMPORT_HISTORY_VIAS)[number];

/** Groups of the «Estado» filter: both sources name their statuses differently. */
export const IMPORT_HISTORY_STATUS_GROUPS = [
  'draft',
  'running',
  'completed',
  'partial',
  'failed',
  'discarded',
  'undone',
] as const;
export type ImportHistoryStatusGroup = (typeof IMPORT_HISTORY_STATUS_GROUPS)[number];

/** The union is paged in memory over light keys: `page × limit` stays bounded. */
export const IMPORT_HISTORY_MAX_PAGE = 500;
export const IMPORT_HISTORY_MAX_LIMIT = 50;

/** Never accepts a `store_id`: the store always comes from the request context. */
export class QueryImportHistoryDto {
  /** `true` = only what is loading now (`{ lock_type, status, public_id? }`, §14.12). */
  @ApiPropertyOptional({ enum: ['true', 'false'] })
  @IsOptional()
  @IsIn(['true', 'false'])
  active?: string;

  @ApiPropertyOptional({ enum: IMPORT_HISTORY_VIAS })
  @IsOptional()
  @IsIn(IMPORT_HISTORY_VIAS)
  via?: ImportHistoryVia;

  @ApiPropertyOptional({ enum: IMPORT_HISTORY_STATUS_GROUPS })
  @IsOptional()
  @IsIn(IMPORT_HISTORY_STATUS_GROUPS)
  status?: ImportHistoryStatusGroup;

  @ApiPropertyOptional({ enum: IMPORT_TARGET_KEYS })
  @IsOptional()
  @IsIn(IMPORT_TARGET_KEYS)
  module?: ImportTargetKey;

  @ApiPropertyOptional({ description: 'Parte del nombre del archivo' })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  search?: string;

  @ApiPropertyOptional({ default: 1, maximum: IMPORT_HISTORY_MAX_PAGE })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(IMPORT_HISTORY_MAX_PAGE)
  page?: number = 1;

  @ApiPropertyOptional({ default: 20, maximum: IMPORT_HISTORY_MAX_LIMIT })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(IMPORT_HISTORY_MAX_LIMIT)
  limit?: number = 20;
}
