import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import {
  LOSS_BEARERS,
  RESEND_ORIGINS,
  SHORTAGE_ACTIONS,
  type LossBearer,
  type ResendOrigin,
  type ShortageAction,
} from '../transfer-shortage';

/** QUI-1452 — los comparten la tienda y la organización. */
export class ShortageDecisionDto {
  /** Línea del traslado (`stock_transfer_items.id`). */
  @IsInt()
  @Min(1)
  id!: number;

  @IsIn([...SHORTAGE_ACTIONS])
  action!: ShortageAction;

  @IsInt()
  @Min(1)
  quantity!: number;

  /** Quién asume la pérdida. Solo con `lost` entre tiendas distintas. */
  @IsOptional()
  @IsIn([...LOSS_BEARERS])
  loss_bearer?: LossBearer;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(1000)
  @IsString({ each: true })
  serial_numbers?: string[];

  @IsOptional()
  @IsInt()
  @Min(0)
  expected_pending?: number;
}

export class ResolveShortagesDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(1000)
  @ValidateNested({ each: true })
  @Type(() => ShortageDecisionDto)
  shortages!: ShortageDecisionDto[];
}

export class ResendItemDto {
  @IsInt()
  @Min(1)
  id!: number;

  @IsInt()
  @Min(1)
  quantity!: number;

  /** Nunca salieron del origen, o salieron y se perdieron. */
  @IsIn([...RESEND_ORIGINS])
  missing_were!: ResendOrigin;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(1000)
  @IsString({ each: true })
  serial_numbers?: string[];
}

export class ResendShortageDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(1000)
  @ValidateNested({ each: true })
  @Type(() => ResendItemDto)
  items!: ResendItemDto[];
}

export class RecoverItemDto {
  /** Registro de la pérdida (`stock_transfer_events.id`). */
  @IsInt()
  @Min(1)
  event_id!: number;

  @IsInt()
  @Min(1)
  quantity!: number;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(1000)
  @IsString({ each: true })
  serial_numbers?: string[];
}

export class RecoverLossDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(1000)
  @ValidateNested({ each: true })
  @Type(() => RecoverItemDto)
  items!: RecoverItemDto[];
}
