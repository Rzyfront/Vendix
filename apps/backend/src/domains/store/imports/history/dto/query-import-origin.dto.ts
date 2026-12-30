import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, Max, Min } from 'class-validator';
import { IMPORT_RUN_ENTITIES, type ImportRunEntity } from '../../common/import-run-entities.filter';

/** Highest id Postgres takes in an INTEGER column. */
const INT4_MAX = 2_147_483_647;

/** Never accepts a `store_id`: the store always comes from the request context. */
export class QueryImportOriginDto {
  @ApiProperty({ enum: IMPORT_RUN_ENTITIES })
  @IsIn(IMPORT_RUN_ENTITIES)
  entity!: ImportRunEntity;

  @ApiProperty()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(INT4_MAX)
  entity_id!: number;
}
