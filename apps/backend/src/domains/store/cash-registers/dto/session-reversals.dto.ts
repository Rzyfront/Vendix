import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';
import {
  DELIVERY_STATES,
  EXPLAINED_OUTCOMES,
  type DeliveryState,
  type ExplainedOutcome,
} from '../../analytics/services/sale-reversals/sale-reversals.types';

/** QUI-1378 — one page of «Canceladas» or «Devueltas» of a cash session. */
export class SessionReversalsQueryDto {
  @IsIn(['cancellation', 'refund'])
  kind: 'cancellation' | 'refund';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @IsOptional()
  @IsIn(DELIVERY_STATES)
  delivery_state?: DeliveryState;

  @IsOptional()
  // `obj`: implicit conversion would turn the text 'false' into true.
  @Transform(({ obj }) => obj?.unexplained === true || obj?.unexplained === 'true')
  @IsBoolean()
  unexplained?: boolean;
}

/** QUI-1378 — what was done with a delivered and cancelled product. */
export class ExplainReversalDto {
  @IsIn(EXPLAINED_OUTCOMES)
  outcome: ExplainedOutcome;

  /** Required for «Otra explicación»: without it nothing would be explained. */
  @ValidateIf((dto: ExplainReversalDto) => dto.outcome === 'other' || dto.note != null)
  @IsString()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @MinLength(3, { message: 'Escribe qué pasó con el producto (mínimo 3 caracteres)' })
  @MaxLength(300)
  note?: string;
}
