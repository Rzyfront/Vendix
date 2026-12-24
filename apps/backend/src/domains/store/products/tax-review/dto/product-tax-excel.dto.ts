import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

export class TaxExcelItemDto {
  @ApiProperty({ description: 'Producto a cambiar' })
  @IsInt()
  @Min(1)
  product_id: number;

  @ApiPropertyOptional({
    description: 'Impuesto nuevo. Vacío: sin impuesto, o excluido de IVA.',
    nullable: true,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  tax_category_id?: number | null;

  @ApiProperty({ description: 'true si el producto queda excluido de IVA' })
  @IsBoolean()
  excluded: boolean;

  @ApiProperty({ description: 'Impuesto que se vio en el resumen' })
  @IsString()
  @MaxLength(500)
  fingerprint: string;
}

export class ApplyTaxExcelDto {
  @ApiProperty({ description: 'Identificador del resumen aprobado' })
  @IsUUID()
  batch_id: string;

  @ApiProperty({ type: [TaxExcelItemDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => TaxExcelItemDto)
  items: TaxExcelItemDto[];
}

export class TaxHistoryQueryDto {
  @ApiPropertyOptional({ description: 'Solo los cambios de este producto' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  product_id?: number;
}
