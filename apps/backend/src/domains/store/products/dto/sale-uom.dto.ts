import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsBoolean, IsInt, IsOptional } from 'class-validator';

/**
 * QUI-978 — una UoM en la que se puede vender el producto.
 */
export class SaleUomDto {
  @ApiPropertyOptional({ description: 'Id en el catálogo units_of_measure.' })
  @IsInt()
  @Type(() => Number)
  uom_id!: number;

  @ApiPropertyOptional({ description: 'La principal: pide el peso en ella y el precio está expresado en ella. Exactamente una por producto.' })
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  is_principal?: boolean;
}
