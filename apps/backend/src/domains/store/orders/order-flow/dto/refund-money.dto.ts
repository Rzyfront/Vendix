import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from 'class-validator';
import { Transform } from 'class-transformer';
import { ORDER_EFFECTS, type OrderEffect } from '../../shared/returned-money.util';

const trimmed = Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));

export class PreviewMoneyRefundDto {
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  amount!: number;

  /** Pago que se devuelve. Opcional si la orden tiene uno solo por devolver. */
  @IsOptional()
  @IsInt()
  payment_id?: number;
}

/** QUI-1397 — devolver dinero sin que vuelva el producto. */
export class CreateMoneyRefundDto extends PreviewMoneyRefundDto {
  @IsIn(['original_payment', 'cash', 'bank_transfer', 'store_credit'])
  refund_method!: 'original_payment' | 'cash' | 'bank_transfer' | 'store_credit';

  /** Siempre lo elige la persona. */
  @IsIn(ORDER_EFFECTS, { message: 'Elige si el cliente lo sigue debiendo o si queda como descuento.' })
  order_effect!: OrderEffect;

  @trimmed
  @IsString()
  @IsNotEmpty({ message: 'Escribe el motivo.' })
  @MaxLength(500)
  reason!: string;

  /** Lo pagado que vio la persona: si otra devolución o cobro lo cambió, no se repite. */
  @IsOptional()
  @IsNumber()
  expected_paid?: number;
}

/** QUI-1397 — dejar como descuento una devolución que dejó el pedido debiendo. */
export class DiscountRefundDto {
  @trimmed
  @IsString()
  @IsNotEmpty({ message: 'Escribe el motivo.' })
  @MaxLength(500)
  reason!: string;
}
