import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsNumber,
  IsInt,
  IsArray,
  ValidateNested,
  IsDateString,
  IsEnum,
  IsBoolean,
  Min,
  MaxLength,
  IsIn,
} from 'class-validator';
import { Type, Transform } from 'class-transformer';
import { PartialType } from '@nestjs/mapped-types';

/** QUI-893 B2 — ways the money of a cancelled layaway goes back. */
export const LAYAWAY_REFUND_METHODS = [
  'cash',
  'bank_transfer',
  'card',
  'wallet',
] as const;
export type LayawayRefundMethod = (typeof LAYAWAY_REFUND_METHODS)[number];

// ===== Items sub-DTO =====

export class LayawayItemDto {
  @IsInt()
  @Type(() => Number)
  product_id: number;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  product_variant_id?: number;

  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  product_name: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  variant_name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  sku?: string;

  @IsInt()
  @Min(1)
  @Type(() => Number)
  quantity: number;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Type(() => Number)
  unit_price: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Type(() => Number)
  discount_amount?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Type(() => Number)
  tax_amount?: number;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  location_id?: number;

  /**
   * Multi-tarifa / presentación de venta aplicada a esta línea (opcional).
   *
   * Mismo contrato que en orders, quotations y el cobro POS: si viaja, el
   * backend valida server-side el permiso `store:products:apply_pricing_tier`
   * y el allowlist producto↔tarifa, y `quantity` pasa a contar PAQUETES —el
   * consumo real de stock sale de la cascada de empaque, no de `quantity`—.
   *
   * OJO: `layaway_items` todavía no tiene columnas para snapshotear la tarifa
   * (`applied_price_tier_id`, `stock_units_consumed`, `price_unit_quantity`),
   * así que hoy el dato gobierna el cálculo y la reserva pero no queda
   * persistido en la línea. La reversa al cancelar no depende de ese snapshot:
   * `releaseReservationsByReference` trabaja sobre las filas de reserva, que sí
   * guardan las unidades reales.
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  applied_price_tier_id?: number;
}

// ===== Installment sub-DTO =====

export class LayawayInstallmentDto {
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Type(() => Number)
  amount: number;

  @IsDateString()
  due_date: string;
}

// ===== Create DTO =====

export class CreateLayawayDto {
  @IsInt()
  @Type(() => Number)
  customer_id: number;

  @IsOptional()
  @IsString()
  @MaxLength(10)
  currency?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Type(() => Number)
  down_payment_amount?: number;

  /** Obligatorio con cuota inicial (`LAY_PAYMENT_METHOD_REQUIRED_001`). */
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  down_payment_method_id?: number;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsString()
  internal_notes?: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => LayawayItemDto)
  items: LayawayItemDto[];

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => LayawayInstallmentDto)
  installments: LayawayInstallmentDto[];
}

// ===== Query DTO =====

export class LayawayQueryDto {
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
  @IsString()
  state?: string;

  @IsOptional()
  @Transform(({ value }) => parseInt(value))
  @IsInt()
  customer_id?: number;
}

// ===== Make Payment DTO =====

export class MakeLayawayPaymentDto {
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Type(() => Number)
  amount: number;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  installment_id?: number;

  /**
   * Obligatorio: lo exige el servicio (`LAY_PAYMENT_METHOD_REQUIRED_001`), con un
   * mensaje que la persona entiende.
   */
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  store_payment_method_id?: number;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  transaction_id?: string;

  @IsOptional()
  @IsString()
  notes?: string;
}

// ===== Modify Installments DTO =====

export class ModifyInstallmentDto {
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  id?: number;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Type(() => Number)
  amount: number;

  @IsDateString()
  due_date: string;
}

export class ModifyInstallmentsDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ModifyInstallmentDto)
  installments: ModifyInstallmentDto[];
}

// ===== Cancel DTO =====

export class CancelLayawayDto {
  @IsString()
  @IsNotEmpty()
  cancellation_reason: string;

  /**
   * Monto a devolver al cliente del anticipo pagado. Si se omite, se asume la
   * devolución total de lo pagado (refund = total_paid, sin penalización).
   */
  @IsOptional()
  @IsNumber()
  @Min(0)
  refund_amount?: number;

  /**
   * Penalización retenida por la cancelación (se reconoce como otro ingreso).
   * Si se omite, es 0. Debe cumplir: refund_amount + cancellation_fee == total_paid.
   */
  @IsOptional()
  @IsNumber()
  @Min(0)
  cancellation_fee?: number;

  /**
   * QUI-893 B2 — how the refund leaves. Required when the refund is > 0:
   * `cash` (canceller's drawer, cash_out), `bank_transfer` / `card`
   * (informative row per track_non_cash_payments) or `wallet` (customer
   * balance).
   */
  @IsOptional()
  @IsIn(LAYAWAY_REFUND_METHODS)
  refund_method?: LayawayRefundMethod;
}
