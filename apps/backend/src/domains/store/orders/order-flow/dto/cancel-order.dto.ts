import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  Min,
  IsString,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';

/** S6 — the choice for ONE completed production order of the cancelled sale. */
export class ProductionDispositionChoiceDto {
  @IsInt()
  production_order_id: number;

  @IsIn(['release', 'waste'])
  disposition: 'release' | 'waste';
}

export class CancelOrderDto {
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason: string;

  @IsOptional()
  @IsIn(['reuse', 'waste'])
  kitchenDisposition?: 'reuse' | 'waste';

  /**
   * QUI-995 — what to do with finished goods already produced for this sale:
   * `release` returns them to sellable stock, `waste` writes them off. Optional:
   * when omitted every completed order is released (reuse) and the
   * cancellation is never blocked. Applies to every production order that has
   * no choice of its own in `productionDispositions`.
   */
  @IsOptional()
  @IsIn(['release', 'waste'])
  productionDisposition?: 'release' | 'waste';

  /** S6 — one choice per production order; wins over `productionDisposition`. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => ProductionDispositionChoiceDto)
  productionDispositions?: ProductionDispositionChoiceDto[];

  /**
   * cod-auto-invoicing S5 — the operator confirmed that a TOTAL credit note is
   * emitted for every DIAN-accepted invoice of the order before cancelling.
   * Without it the ORD_CANCEL_CREDIT_NOTE_REQUIRED_001 guard applies as before.
   */
  @IsOptional()
  @IsBoolean()
  issueCreditNote?: boolean;

  /**
   * QUI-1015 — pesos kept from the advance of a scheduled order. Omitted = the
   * store policy's suggestion. Anything different from the suggestion needs the
   * `store:scheduled_orders:override_retention` permission and a reason.
   */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  retention_amount?: number;

  /**
   * QUI-1015 S1 — where the part that is not retained goes. Omitted = the store
   * policy's. A different one needs the override permission and a reason.
   */
  @IsOptional()
  @IsIn(['original_payment', 'store_credit'])
  refund_destination?: 'original_payment' | 'store_credit';

  /** QUI-1015 — why the retention differs from the suggestion. */
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MaxLength(500)
  retention_reason?: string;
}
