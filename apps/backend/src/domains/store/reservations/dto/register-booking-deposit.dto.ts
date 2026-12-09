import { IsIn, IsInt, IsNumber, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { payment_methods_type_enum } from '@prisma/client';

/**
 * Body of `POST store/reservations/:id/deposit-payment` (QUI-1166 «Registrar anticipo»): the consumable
 * deposit of a station booking received at the desk after the booking was created.
 */
export class RegisterBookingDepositDto {
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'El anticipo debe tener máximo 2 decimales' })
  @Min(0.01, { message: 'El anticipo debe ser mayor a cero' })
  @Max(9_999_999_999.99)
  amount: number;

  /** Canonical method: cash, bank_transfer, card... Defaults to cash. */
  @IsOptional()
  @IsIn(Object.values(payment_methods_type_enum), { message: 'El método de pago no es válido' })
  method?: string;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  store_payment_method_id?: number;

  /** QUI-1195: destination account of a transfer; required when the store has accounts for it. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  bank_account_id?: number;

  /** Idempotency key of the dialog: a double submit registers one deposit. */
  @IsString()
  @MaxLength(100)
  request_id: string;
}
