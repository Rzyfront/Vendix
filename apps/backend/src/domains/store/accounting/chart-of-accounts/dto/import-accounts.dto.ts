import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

/** Max rows of one import: a full PUC (Decreto 2650) has about 3,000. */
export const MAX_IMPORT_ACCOUNTS = 5000;

/**
 * r3 H2 — one row of a custom chart import. Only shape is checked here: the
 * import planner (`planAccountImport`) validates code, type and hierarchy row
 * by row so the person sees every problem of the file at once.
 */
export class ImportAccountRowDto {
  @IsString()
  @MaxLength(40)
  code: string;

  @IsString()
  @MaxLength(300)
  name: string;

  /** Free text (`asset`, `Activo`, `GASTOS`…) or empty: derived from the class. */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  account_type?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  parent_code?: string;
}

export class ImportAccountsDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_IMPORT_ACCOUNTS)
  @ValidateNested({ each: true })
  @Type(() => ImportAccountRowDto)
  accounts: ImportAccountRowDto[];
}
