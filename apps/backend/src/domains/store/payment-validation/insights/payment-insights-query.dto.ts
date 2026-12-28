import { IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { IsNotAfterDate } from '@common/validators/date-range-order.validator';
import { normalizeMultiValue } from '../../analytics/dto/payments-analytics-query.dto';
import { BLOCKED_REASONS, BlockedReason, INSIGHT_KINDS, InsightKind } from './payment-insights.types';

const DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

/** Fechas `YYYY-MM-DD` en la zona de cada tienda; sin fechas, el mes en curso. */
export class PaymentInsightsQueryDto {
  @IsOptional()
  @Matches(DAY)
  @IsNotAfterDate('date_to')
  date_from?: string;

  @IsOptional()
  @Matches(DAY)
  date_to?: string;

  /** Sin sedes: todas las que la persona puede ver. */
  @IsOptional()
  // NaN se conserva a propósito: @IsInt({ each }) lo rechaza con 400.
  @Transform(({ value }) => normalizeMultiValue({ value })?.map((part) => Number(part)))
  @IsInt({ each: true })
  store_ids?: number[];
}

/** Los pagos detrás de un número del panel. */
export class PaymentInsightsItemsDto extends PaymentInsightsQueryDto {
  @IsIn(INSIGHT_KINDS as unknown as string[])
  kind!: InsightKind;

  @IsOptional()
  @IsIn(BLOCKED_REASONS as unknown as string[])
  reason?: BlockedReason;

  /** Clave del banco, como llega en `banks`. */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  bank?: string;

  /** Id de la persona; 0 = sin persona. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  cashier_id?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(23)
  hour?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}
