import {
  IsArray,
  ArrayMinSize,
  ArrayMaxSize,
  IsIn,
  IsInt,
  IsOptional,
  IsNumber,
  ValidateNested,
} from 'class-validator';
import { Type, Transform } from 'class-transformer';
import { CreateOrderItemDto } from './create-order.dto';
import { OrderLineBookingDto } from './order-line-booking.dto';

/**
 * N2 (PR #1003): `option_ids` se declara solo para responder un error claro
 * (`OPT_DRAFT_ADD_LOCKED`) en vez de un 400 genérico del whitelist: este
 * endpoint no vende adiciones y el servicio rechaza cualquier línea que las
 * traiga.
 */
export class UpdateOrderItemDto extends CreateOrderItemDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsInt({ each: true })
  @Type(() => Number)
  option_ids?: number[];

  // QUI-999: the cashier's choice for a producible line with stock ("Cajero
  // elige"). Honored by the server only where the matrix lets the cashier pick;
  // an existing line keeps its persisted destination when it is omitted.
  @IsOptional()
  @IsIn(['stock', 'production'])
  fulfillment_destination?: 'stock' | 'production';

  // QUI-1089: schedule of a NEW service line, configured in the POS cart.
  // The booking is created in the same transaction that persists the line;
  // a line that already has its booking sends `booking_id` instead.
  @IsOptional()
  @ValidateNested()
  @Type(() => OrderLineBookingDto)
  booking?: OrderLineBookingDto;
}

export class UpdateOrderItemsDto {
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => UpdateOrderItemDto)
  items: UpdateOrderItemDto[];

  @IsOptional()
  @Transform(({ value }) => parseFloat(value))
  @IsNumber({ maxDecimalPlaces: 2 })
  subtotal?: number;

  @IsOptional()
  @Transform(({ value }) => parseFloat(value))
  @IsNumber({ maxDecimalPlaces: 2 })
  tax_amount?: number;

  @IsOptional()
  @Transform(({ value }) => parseFloat(value))
  @IsNumber({ maxDecimalPlaces: 2 })
  discount_amount?: number;

  @IsOptional()
  @Transform(({ value }) => parseFloat(value))
  @IsNumber({ maxDecimalPlaces: 2 })
  total_amount?: number;
}
