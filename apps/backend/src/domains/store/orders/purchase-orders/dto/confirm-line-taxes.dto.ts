import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsNumber,
  IsOptional,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import { PURCHASE_ORDER_CREATE_ITEMS_MAX } from './create-purchase-order.dto';

export class LineTaxAnswerDto {
  @ApiProperty({ description: 'purchase_order_items.id' })
  @IsInt()
  line_id: number;

  @ApiProperty({ description: 'Porcentaje de IVA; 0 = el proveedor no lo cobra' })
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  tax_rate: number;

  @ApiPropertyOptional({
    description: 'El costo guardado ya traía el IVA adentro: se extrae y el total no cambia',
  })
  @IsOptional()
  @IsBoolean()
  prices_include_tax?: boolean;
}

/** Respuesta a «¿Esta compra lleva IVA?» de las líneas sin confirmar. */
export class ConfirmLineTaxesDto {
  @ApiProperty({ type: [LineTaxAnswerDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(PURCHASE_ORDER_CREATE_ITEMS_MAX)
  @ValidateNested({ each: true })
  @Type(() => LineTaxAnswerDto)
  lines: LineTaxAnswerDto[];
}
