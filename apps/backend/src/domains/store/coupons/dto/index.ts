import {
  IsString,
  IsOptional,
  IsInt,
  IsNotEmpty,
  MinLength,
  MaxLength,
  Min,
  IsEnum,
  IsNumber,
  IsBoolean,
  IsDateString,
  IsArray,
  Max,
  ValidateNested,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { PartialType } from '@nestjs/mapped-types';
import { QueryBoolean } from '@common/decorators/query-boolean.decorator';

export enum CouponDiscountType {
  PERCENTAGE = 'PERCENTAGE',
  FIXED_AMOUNT = 'FIXED_AMOUNT',
}

export enum CouponAppliesTo {
  ALL_PRODUCTS = 'ALL_PRODUCTS',
  SPECIFIC_PRODUCTS = 'SPECIFIC_PRODUCTS',
  SPECIFIC_CATEGORIES = 'SPECIFIC_CATEGORIES',
}

export class CreateCouponDto {
  @IsString()
  @IsNotEmpty()
  @MinLength(3)
  @MaxLength(50)
  @Transform(({ value }) => value?.toUpperCase().trim())
  code: string;

  @IsString()
  @IsNotEmpty()
  @MinLength(2)
  @MaxLength(255)
  name: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsEnum(CouponDiscountType)
  discount_type: CouponDiscountType;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Type(() => Number)
  discount_value: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Type(() => Number)
  min_purchase_amount?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Type(() => Number)
  max_discount_amount?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  max_uses?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  max_uses_per_customer?: number;

  @IsDateString()
  valid_from: string;

  @IsDateString()
  valid_until: string;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;

  @IsOptional()
  @IsEnum(CouponAppliesTo)
  applies_to?: CouponAppliesTo;

  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  @Type(() => Number)
  product_ids?: number[];

  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  @Type(() => Number)
  category_ids?: number[];
}

export class UpdateCouponDto extends PartialType(CreateCouponDto) {}

export class CouponQueryDto {
  @IsOptional()
  @Transform(({ value }) => parseInt(value))
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Transform(({ value }) => parseInt(value))
  @IsInt()
  @Min(1)
  limit?: number = 10;

  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @IsString()
  sort_by?: string = 'created_at';

  @IsOptional()
  @IsString()
  sort_order?: 'asc' | 'desc' = 'desc';

  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  is_active?: boolean;

  @IsOptional()
  @IsEnum(CouponDiscountType)
  discount_type?: CouponDiscountType;
}

export class ValidateCouponItemDto {
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  product_id?: number;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  category_id?: number;

  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  @Type(() => Number)
  category_ids?: number[];

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Type(() => Number)
  line_total: number;

  /**
   * Parte de las promociones (de producto o de toda la orden) que `line_total`
   * todavía NO trae restada: al cupón le queda `line_total − promotion_discount`.
   * 0 o ausente cuando `line_total` ya viene rebajado (tienda en línea). Ningún
   * cupón actual lo usa: solo los que van a su producto (QUI-1492).
   */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Type(() => Number)
  promotion_discount?: number;

  /**
   * Opcionales (aditivos): si el código resulta ser una PROMOCIÓN, el motor
   * necesita cantidad y precio unitario para escalas por cantidad. Los cupones
   * los ignoran.
   */
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Type(() => Number)
  quantity?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Type(() => Number)
  unit_price?: number;

  /** Lista de precios de la línea. Por sí sola no dice que sea una caja. */
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  applied_price_tier_id?: number;

  /** Unidades de inventario que gasta una caja (cajas × empaque); sin caja no viaja. */
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Type(() => Number)
  stock_units_consumed?: number;

  /** Peso de una línea de balanza: `unit_price` es el precio por kilo. */
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Type(() => Number)
  weight?: number;

  /** Variante vendida (`null` = sin variante): un premio puede ser de una sola. */
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  variant_id?: number | null;
}

export class ValidateCouponDto {
  @IsString()
  @IsNotEmpty()
  @Transform(({ value }) => value?.toUpperCase().trim())
  code: string;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Type(() => Number)
  cart_subtotal: number;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  customer_id?: number;

  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  @Type(() => Number)
  product_ids?: number[];

  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  @Type(() => Number)
  category_ids?: number[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ValidateCouponItemDto)
  items?: ValidateCouponItemDto[];
}

/** Venta nueva de la caja: qué promociones automáticas le tocan. */
export class QuoteAutomaticPromotionsDto {
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  customer_id?: number;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ValidateCouponItemDto)
  items: ValidateCouponItemDto[];
}

/** Casilla de código del POS: el mismo cuerpo, más la orden que se edita. */
export class ValidateDiscountCodeDto extends ValidateCouponDto {
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  order_id?: number;
}
