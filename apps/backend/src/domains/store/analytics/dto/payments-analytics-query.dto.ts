import { IsEnum, IsIn, IsInt, IsOptional, IsString } from 'class-validator';
import { Transform } from 'class-transformer';
import { payments_state_enum } from '@prisma/client';
import { AnalyticsQueryDto } from './analytics-query.dto';
import { normalizeIntMultiValue, normalizeMultiValue } from './multi-value.util';

export { normalizeMultiValue };

export const PAYMENTS_SORT_FIELDS = [
  'effective_date',
  'amount',
  'state',
] as const;
export type PaymentsSortField = (typeof PAYMENTS_SORT_FIELDS)[number];

/**
 * Filtros del reporte y la analítica de pagos. Sin `state` se incluyen todos
 * los estados. La fecha efectiva es `COALESCE(paid_at, created_at)` en la zona
 * horaria de la tienda (rango resuelto por `parseDateRange`).
 */
export class PaymentsAnalyticsQueryDto extends AnalyticsQueryDto {
  @IsOptional()
  @Transform(normalizeMultiValue)
  @IsEnum(payments_state_enum, { each: true })
  state?: payments_state_enum[];

  /** `store_payment_methods.id` (multi: CSV o repetido). */
  @IsOptional()
  @Transform(normalizeIntMultiValue)
  @IsInt({ each: true })
  payment_method_id?: number[];

  /** Vendedor de la orden (`users.id`, multi). */
  @IsOptional()
  @Transform(normalizeIntMultiValue)
  @IsInt({ each: true })
  seller_user_id?: number[];

  /** Quién recibió el pago (`users.id`, multi). */
  @IsOptional()
  @Transform(normalizeIntMultiValue)
  @IsInt({ each: true })
  collected_by_user_id?: number[];

  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @IsIn(PAYMENTS_SORT_FIELDS)
  sort_by?: PaymentsSortField;

  @IsOptional()
  @IsIn(['asc', 'desc'])
  sort_order?: 'asc' | 'desc' = 'desc';
}
