import { IsInt, IsISO8601, IsNumber, IsOptional, IsString, Matches, Max, Min } from 'class-validator';

import { REF_PATTERN as PAYMENT_REF } from '../payment-validation.types';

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

/** Uno de los pagos iguales que mostró la consulta. */
export class PickPaymentCheckDto {
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  notice_id!: number;
}

export class ApplyPaymentCheckDto {
  @Matches(PAYMENT_REF)
  payment_ref!: string;
}
