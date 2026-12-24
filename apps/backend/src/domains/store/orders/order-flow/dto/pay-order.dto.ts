import {
  IsArray,
  ArrayMinSize,
  ArrayMaxSize,
  IsInt,
  IsEnum,
  IsOptional,
  IsNumber,
  Min,
  IsString,
  IsObject,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import {
  IsSellerCode,
  normalizeSellerCodeInput,
} from '../../../sellers/seller-code.util';
import { PaymentLegDto } from '../../../payments/dto/payment-leg.dto';

export enum PaymentType {
  DIRECT = 'direct',
  ONLINE = 'online',
}

export class PayOrderDto {
  @IsInt()
  store_payment_method_id: number;

  @IsEnum(PaymentType)
  payment_type: PaymentType;

  @IsOptional()
  @IsNumber()
  @Min(0)
  amount_received?: number;

  // Credit payment fields
  /**
   * Fase 2 paso 5 — carril "registrar pago": SÓLO `flow/pay` sobre una orden
   * con pago `pending` de confirmación manual (`isManualConfirmationPending`)
   * —o con un parcial ya registrado (`pending_payment` + abonos `succeeded`)—
   * lee este campo, y entonces define LO COBRADO (no el total de la orden):
   * `amount` < saldo → pago parcial (la orden sigue en `pending_payment` con
   * `remaining_balance` actualizado, sin transición, sin stock ni factura);
   * `amount` = saldo → flujo actual. En efectivo, `amount_received` > `amount`
   * produce vuelto (`change`); lo no-efectivo nunca supera el saldo
   * (`PAY_MULTI_TENDER_SUM_MISMATCH` / `PAY_INVALID_AMOUNT_001`). Fuera del
   * carril manual este campo se ignora como siempre.
   */
  @IsOptional()
  @IsNumber()
  @Min(0.01)
  amount?: number;

  @IsOptional()
  @IsInt()
  installment_id?: number;

  @IsOptional()
  @IsString()
  payment_reference?: string;

  /**
   * B23 — clave de idempotencia opcional (hasta 64 caracteres). Se guarda en
   * `payments.financial_idempotency_key`; un reintento con la misma clave sobre
   * una orden ya cobrada devuelve el estado actual sin crear otro pago.
   */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  idempotency_key?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  bank_account_id?: number;

  /**
   * QUI-1284 — código de vendedor digitado en el POS al cobrar una orden
   * guardada que no tiene vendedor. Lo valida el servidor; nunca es obligatorio.
   */
  @Transform(normalizeSellerCodeInput)
  @IsOptional()
  @IsSellerCode()
  seller_code?: string | null;

  /**
   * Cobro multimétodo: 2..5 tramos. De contado, su suma debe ser igual al
   * total a cobrar (`amountToCharge`); en un abono a crédito
   * (`credit-payment`, QUI-1287) puede ser menor al saldo. Sólo se acepta con
   * `payment_type: 'direct'`. Si no llega, el cobro sigue el camino escalar de
   * siempre. Ver `normalizePaymentLegs`.
   */
  @IsOptional()
  @IsArray()
  @ArrayMinSize(2)
  @ArrayMaxSize(5)
  @ValidateNested({ each: true })
  @Type(() => PaymentLegDto)
  payments?: PaymentLegDto[];

  /**
   * QUI-1287 — solo `credit-payment`: datos del medio en línea (Nequi, PSE,
   * tarjeta tokenizada…) del tramo Wompi del abono. El monto, la moneda y la
   * referencia salen siempre del pago reservado en el servidor.
   */
  @IsOptional()
  @IsObject()
  wompi_payment_method?: Record<string, unknown>;

  /** URL a la que vuelve el navegador después de la página del banco. */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  return_url?: string;

  // ── Propina (T3) ────────────────────────────────────────────────────────
  // Mismos nombres y validadores que `CreatePosPaymentDto`: el frontend usa
  // un solo `app-payment-collector` para POS, mesa y detalle de orden, así
  // que el contrato tiene que ser idéntico en los tres destinos. Cambiar un
  // nombre aquí convierte el envío del collector en un 400 por
  // `forbidNonWhitelisted`, no en un campo ignorado.
  //
  // La resolución (porcentaje → monto anclado) la hace `resolveTip`
  // (common/utils/tip.util.ts), compartida con el cierre de mesa del POS.

  /** Monto de propina. Si llega, gana sobre cualquier porcentaje. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Type(() => Number)
  tip_amount?: number;

  /**
   * Modo elegido por el operador. 'percentage' → `tip_value` es el % (0-100)
   * y se calcula sobre el subtotal de venta. 'fixed' → `tip_value` es el
   * monto. Si no llega y hubo monto, el backend asume 'fixed'.
   */
  @IsOptional()
  @IsEnum(['percentage', 'fixed'])
  tip_type?: 'percentage' | 'fixed';

  /** Valor base: % si `tip_type='percentage'`, monto si 'fixed'. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Type(() => Number)
  tip_value?: number;

  /**
   * Mesero que recibe la propina. Atribución para informes; esta iteración
   * NO reparte ni liquida. FK a users.id (ON DELETE SET NULL).
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  tip_waiter_id?: number;
}
