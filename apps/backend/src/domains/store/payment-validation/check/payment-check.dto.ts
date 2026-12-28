import { IsISO8601, IsNumber, IsOptional, IsString, Matches, Max, Min } from 'class-validator';

const PAYMENT_REF = /^(order_payment|payment_request):[1-9]\d{0,9}$/;

/**
 * Solo la foto (por su id) o el valor. Lo leído, la huella del archivo y la
 * tienda nunca se aceptan de fuera: la validación global rechaza campos de más.
 */
export class CreatePaymentCheckDto {
  @IsOptional()
  @IsString()
  @Matches(/^att_\d{1,10}$/)
  attachment_id?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  @Max(1_000_000_000)
  amount?: number;

  /** ISO con zona. */
  @IsOptional()
  @IsISO8601({ strict: true })
  around?: string;

  @IsOptional()
  @Matches(PAYMENT_REF)
  payment_ref?: string;
}

export class ApplyPaymentCheckDto {
  @Matches(PAYMENT_REF)
  payment_ref!: string;
}
