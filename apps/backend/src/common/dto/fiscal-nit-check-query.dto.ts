import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, MaxLength, Min } from 'class-validator';

/** Query de `GET .../settings/fiscal-data/nit-check` (QUI-1451). */
export class FiscalNitCheckQueryDto {
  @IsString()
  @MaxLength(30)
  nit: string;

  /** Solo desde la organización: la tienda que se está configurando. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  store_id?: number;
}
