import { Type } from 'class-transformer';
import { IsInt, IsNumber, IsOptional, IsString, MaxLength, Min } from 'class-validator';

/** Viaja en `multipart/form-data` con el comprobante en `file`: los números llegan como texto. */
export class ReportPaymentDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  store_payment_method_id: number;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  amount: number;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  payment_reference?: string;

  /** Clave de este envío: si la red lo repite, no se crea otro aviso. */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  idempotency_key?: string;
}
