import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

const MAX_AMOUNT = 9_999_999_999;

export class LoyaltyPreviewItemDto {
  /** Sin producto (cobro libre) la línea suma a la compra, pero no a «por producto». */
  @IsOptional()
  @IsInt()
  @Min(1)
  product_id?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  variant_id?: number;

  @IsInt()
  @Min(1)
  @Max(1_000_000)
  quantity!: number;

  /** Lo que se cobra por la línea, con impuestos y antes de `discounts`. */
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MAX_AMOUNT)
  total!: number;
}

export class LoyaltyPreviewDto {
  @IsInt()
  @Min(1)
  customer_id!: number;

  /** Vacío: solo el avance y los premios del cliente. */
  @IsArray()
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => LoyaltyPreviewItemDto)
  items!: LoyaltyPreviewItemDto[];

  /** Descuentos de toda la venta, en pesos. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MAX_AMOUNT)
  discounts?: number;

  /** El código puesto en la venta: la unidad que regala un premio no suma sellos. */
  @IsOptional()
  @IsString()
  @MaxLength(50)
  coupon_code?: string;

  /** Si la venta ya existe (mesa, orden por cobrar). */
  @IsOptional()
  @IsInt()
  @Min(1)
  order_id?: number;
}
