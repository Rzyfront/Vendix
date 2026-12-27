import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Matches, Max, Min } from 'class-validator';
import { IMPORT_ROW_OUTCOMES, type ImportRowOutcome } from '../../contracts/imports-contract';

export const IMPORT_OUTCOMES_MAX_LIMIT = 200;

/** Never accepts a `store_id`: the store always comes from the request context. */
export class QueryImportOutcomesDto {
  @ApiPropertyOptional({ description: 'Tabla de la importación (`tables[].table_id`)' })
  @IsOptional()
  @Matches(/^\d{1,18}$/, { message: 'La tabla no es válida.' })
  table_id?: string;

  @ApiPropertyOptional({ enum: IMPORT_ROW_OUTCOMES })
  @IsOptional()
  @IsIn(IMPORT_ROW_OUTCOMES)
  outcome?: ImportRowOutcome;

  @ApiPropertyOptional({ enum: ['true'], description: 'Solo las filas guardadas sin su inventario, cada una con su motivo' })
  @IsOptional()
  @IsIn(['true'])
  without_stock?: 'true';

  @ApiPropertyOptional({ default: 1, minimum: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100_000)
  page?: number = 1;

  @ApiPropertyOptional({ default: 50, maximum: IMPORT_OUTCOMES_MAX_LIMIT })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(IMPORT_OUTCOMES_MAX_LIMIT)
  limit?: number = 50;
}
