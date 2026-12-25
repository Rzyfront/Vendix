import { IsBoolean, IsIn, IsInt, IsOptional } from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { AnalyticsQueryDto } from './analytics-query.dto';
import { normalizeIntMultiValue, normalizeMultiValue } from './multi-value.util';
import {
  DELIVERY_STATES,
  type DeliveryState,
} from '../services/sale-reversals/sale-reversals.types';
import {
  REVERSAL_REASON_CATEGORIES,
  type ReversalReasonCategory,
} from '../utils/reversal-reason.util';

export const REVERSAL_VIEWS = ['sales', 'cancellations', 'kitchen', 'refunds'] as const;
export type ReversalView = (typeof REVERSAL_VIEWS)[number];

export const REVERSAL_EXCLUSIONS = ['test', 'bulk', 'automatic'] as const;

/** QUI-1349 · «Devoluciones y cancelaciones». */
export class SaleReversalsQueryDto extends AnalyticsQueryDto {
  /** Who cancelled or refunded. `0` = «Sin registro», `-1` = «Automático». */
  @IsOptional()
  @Transform(normalizeIntMultiValue)
  @IsInt({ each: true })
  person_user_id?: number[];

  @IsOptional()
  @Transform(normalizeMultiValue)
  @IsIn(REVERSAL_REASON_CATEGORIES, { each: true })
  reason_category?: ReversalReasonCategory[];

  /** Rows to leave out: tests, bulk/support work, automatic ones. */
  @IsOptional()
  @Transform(normalizeMultiValue)
  @IsIn(REVERSAL_EXCLUSIONS, { each: true })
  exclude?: Array<(typeof REVERSAL_EXCLUSIONS)[number]>;

  /** QUI-1378 — one cash session, whatever the period says. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  cash_session_id?: number;

  /** How far the product got before it was cancelled or refunded. */
  @IsOptional()
  @Transform(normalizeMultiValue)
  @IsIn(DELIVERY_STATES, { each: true })
  delivery_state?: DeliveryState[];

  /** Only what was delivered, cancelled and nobody explained. */
  @IsOptional()
  // `obj`: implicit conversion would turn the text 'false' into true.
  @Transform(({ obj }) => {
    const value: unknown = obj?.unexplained;
    if (value === undefined || value === null || value === '') return undefined;
    return value === true || value === 'true';
  })
  @IsBoolean()
  unexplained?: boolean;
}

export class SaleReversalsListQueryDto extends SaleReversalsQueryDto {
  @IsOptional()
  @IsIn(REVERSAL_VIEWS)
  view?: ReversalView;
}
