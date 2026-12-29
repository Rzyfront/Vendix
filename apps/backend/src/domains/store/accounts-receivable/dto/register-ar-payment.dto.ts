import { IsIn, IsNumber, IsOptional, IsString, Min } from 'class-validator';
import { Type } from 'class-transformer';

/** Los medios de «Registrar Cobro» en Cartera, con el nombre que ve la persona. */
export const AR_PAYMENT_METHOD_LABELS = {
  cash: 'Efectivo',
  bank_transfer: 'Transferencia bancaria',
  check: 'Cheque',
} as const;

export type ArPaymentMethod = keyof typeof AR_PAYMENT_METHOD_LABELS;

export const AR_PAYMENT_METHODS = Object.keys(
  AR_PAYMENT_METHOD_LABELS,
) as ArPaymentMethod[];

export class RegisterArPaymentDto {
  @Type(() => Number)
  @IsNumber()
  @Min(0.01)
  amount: number;

  /** Obligatorio: sin él no se sabe si el dinero entró a Caja o a Bancos. */
  @IsIn(AR_PAYMENT_METHODS, {
    message:
      'Falta el medio de pago del abono: cash (efectivo), bank_transfer (transferencia) o check (cheque)',
  })
  payment_method: ArPaymentMethod;

  @IsOptional()
  @IsString()
  reference?: string;

  @IsOptional()
  @IsString()
  notes?: string;
}

/**
 * QUI-893 — entrada interna del servicio. `payment_id` liga el abono a un
 * cobro que ya pasó por el gate de caja (listener de `payment.received` /
 * `installment_payment.received`); nunca viene del cliente HTTP, porque con él
 * el abono se salta el gate y el movimiento de caja.
 */
export interface RegisterArPaymentInput
  extends Omit<RegisterArPaymentDto, 'payment_method'> {
  /** Un cobro ya hecho trae el nombre de su medio; un flujo viejo puede no traerlo. */
  payment_method?: string;
  payment_id?: number;
  /** QUI-1360 — el dinero ya había entrado (sobrante de un pago en línea): no toca la caja. */
  already_received?: boolean;
}
