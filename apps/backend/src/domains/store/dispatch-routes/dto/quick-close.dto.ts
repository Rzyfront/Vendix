import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { ConfirmDispatchNoteItemSerialsDto } from '../../dispatch-notes/dto/confirm-dispatch-note.dto';

/** What happened with a remisión in the quick close. */
export const QUICK_CLOSE_ACTIONS = ['deliver', 'release', 'reject'] as const;
export type QuickCloseAction = (typeof QUICK_CLOSE_ACTIONS)[number];

/** Same methods the per-stop settle offers. */
export const QUICK_CLOSE_METHODS = ['cash', 'transfer', 'card'] as const;
export type QuickCloseMethod = (typeof QUICK_CLOSE_METHODS)[number];

const toNumber = ({ value }: { value: unknown }) =>
  value === null || value === undefined || value === ''
    ? undefined
    : Number(value);

export class QuickCloseItemDto {
  @IsInt()
  @Min(1)
  dispatch_note_item_id: number;

  /** Units NOT delivered (0 = the line was delivered complete). */
  @IsInt()
  @Min(0)
  undelivered_quantity: number;

  /** Which units come back: only when part of a line with serials does. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsInt({ each: true })
  serial_number_ids?: number[];
}

export class QuickCloseWithholdingDto {
  @IsOptional()
  @Transform(toNumber)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  retefuente?: number;

  @IsOptional()
  @Transform(toNumber)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  reteiva?: number;

  @IsOptional()
  @Transform(toNumber)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  reteica?: number;
}

/**
 * Choice for ONE stop. A pending stop that is not listed is delivered complete
 * and collected in cash.
 */
export class QuickCloseStopDto {
  @IsInt()
  @Min(1)
  stop_id: number;

  @IsIn(QUICK_CLOSE_ACTIONS as unknown as string[], {
    message: 'action debe ser: deliver, release o reject',
  })
  action: QuickCloseAction;

  @IsOptional()
  @IsIn(QUICK_CLOSE_METHODS as unknown as string[], {
    message: 'payment_method debe ser: cash, transfer o card',
  })
  payment_method?: QuickCloseMethod;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => QuickCloseItemDto)
  items?: QuickCloseItemDto[];

  /** Customers that withhold: what they retained from this payment. */
  @IsOptional()
  @ValidateNested()
  @Type(() => QuickCloseWithholdingDto)
  withholding_breakdown?: QuickCloseWithholdingDto;

  /** Installments credit only: what the customer paid (0 is valid). */
  @IsOptional()
  @Transform(toNumber)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  collected_amount?: number;
}

export class QuickClosePreviewDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => QuickCloseStopDto)
  stops?: QuickCloseStopDto[];
}

export class QuickCloseDto extends QuickClosePreviewDto {
  /** `token` of the preview the user confirmed: what they saw is what closes. */
  @IsString()
  @MaxLength(64)
  preview_token: string;

  /** Total collection received (all methods). */
  @Transform(({ value }) => Number(value))
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  received_total: number;

  /** Required when `received_total` differs from the expected collection. */
  @IsOptional()
  @IsString()
  @MaxLength(300)
  difference_reason?: string;

  @IsOptional()
  @Transform(toNumber)
  @IsInt()
  @Min(1)
  cash_register_session_id?: number;

  /** Units delivered without a serial: a route that left before asking them. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(1000)
  @ValidateNested({ each: true })
  @Type(() => ConfirmDispatchNoteItemSerialsDto)
  item_serials?: ConfirmDispatchNoteItemSerialsDto[];
}
