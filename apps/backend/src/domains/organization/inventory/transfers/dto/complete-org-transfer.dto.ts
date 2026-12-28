import {
  ArrayMaxSize,
  IsArray,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ShortageDecisionDto } from '../../../../store/orders/stock-transfers/dto/transfer-shortage.dto';

export class CompleteOrgTransferItemDto {
  @IsInt()
  stock_transfer_item_id!: number;

  @IsNumber()
  @Min(0)
  quantity_received!: number;

  /** Pendiente que veía la persona: si cambió, la recepción se rechaza. */
  @IsOptional()
  @IsInt()
  @Min(0)
  expected_pending?: number;
}

/**
 * Payload for the org-level complete (a.k.a. "received") endpoint.
 *
 * The destination location is incremented by `quantity_received` per item.
 * If every item.quantity_received equals item.quantity the transfer is
 * marked `completed` (logical: received); otherwise it remains
 * `in_transit` until the remaining items are received.
 */
export class CompleteOrgTransferDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CompleteOrgTransferItemDto)
  items!: CompleteOrgTransferItemDto[];

  /** QUI-1452 — qué pasa con lo que no llegó. Sin esto, sigue pendiente. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(1000)
  @ValidateNested({ each: true })
  @Type(() => ShortageDecisionDto)
  shortages?: ShortageDecisionDto[];

  @IsOptional()
  @IsString()
  notes?: string;
}
