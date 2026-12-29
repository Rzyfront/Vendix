import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsString,
  IsOptional,
  IsEnum,
  IsNumber,
  IsObject,
  Matches,
  Min,
  MaxLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import {
  dispatch_route_partial_collection_enum,
  dispatch_route_stop_result_enum,
} from '@prisma/client';
import { breakdownLines } from '../utils/stop-payment-breakdown';

/** Per-item reason a unit was NOT delivered (QUI-1127). */
export const PARTIAL_ITEM_REASONS = [
  'rejected_by_customer',
  'damaged',
  'wrong_item',
  'other',
] as const;
export type PartialItemReason = (typeof PARTIAL_ITEM_REASONS)[number];

/** What happens with a returned unit: back to stock or written off. */
export const PARTIAL_ITEM_DISPOSITIONS = ['restock', 'discard'] as const;
export type PartialItemDisposition = (typeof PARTIAL_ITEM_DISPOSITIONS)[number];

/**
 * One undelivered line of a partial delivery. `undelivered_quantity` is the
 * number of units of that remisión line the customer did NOT receive.
 * Business rules (ownership, quantity cap, discard reason) are enforced by
 * `RouteFlowService.prepareSettle` with `DISPATCH_ROUTE_PARTIAL_INVALID`.
 */
export class PartialStopItemDto {
  @IsInt()
  @Min(1)
  dispatch_note_item_id: number;

  @IsInt()
  @Min(1)
  undelivered_quantity: number;

  @IsIn(PARTIAL_ITEM_REASONS as unknown as string[], {
    message:
      'reason debe ser: rejected_by_customer, damaged, wrong_item u other',
  })
  reason: PartialItemReason;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  reason_note?: string;

  @IsIn(PARTIAL_ITEM_DISPOSITIONS as unknown as string[], {
    message: 'disposition debe ser: restock o discard',
  })
  disposition: PartialItemDisposition;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  disposition_reason?: string;

  /**
   * QUI-1376 — serials that were NOT delivered. Required when the line carries
   * serials and only part of it comes back.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsInt({ each: true })
  serial_number_ids?: number[];
}

const toAmount = ({ value }: { value: unknown }) =>
  value === null || value === undefined || value === '' ? 0 : Number(value);

/** Combined collection (QUI-1376): amount per payment method. */
export class StopPaymentBreakdownDto {
  @IsOptional()
  @Transform(toAmount)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  cash?: number;

  @IsOptional()
  @Transform(toAmount)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  transfer?: number;

  @IsOptional()
  @Transform(toAmount)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  card?: number;
}

export const STOP_METHOD_MISSING =
  'Falta el medio de pago: indica si el cliente pagó en efectivo (cash), por transferencia (transfer) o con tarjeta (card).';

/** Se entregó y se recibió dinero, y nadie dijo por dónde entró. */
const collectsMoney = (dto: SettleStopDto) =>
  (dto.result === 'delivered' || dto.result === 'partial') &&
  Number(dto.collected_amount || 0) + Number(dto.anticipo_amount || 0) > 0 &&
  breakdownLines(dto.payment_breakdown).length === 0;

/**
 * Payload de liquidación de una parada de ruta DSD.
 *
 * NO acepta `credit_amount`: la columna no se escribe y no existe el resultado
 * `partial`. Regla de pago por parada entregada: contra entrega y crédito libre
 * (`credit_type` 'free' o null) exigen recaudo + anticipo + retención >= total
 * (o la parada es prepaga); una orden a crédito POR CUOTAS
 * (`payment_form` '2' + `credit_type` 'installments') se entrega con cualquier
 * recaudo, incluido 0: lo cobrado abona las cuotas y la CxC y el saldo sigue en
 * cartera. Si el cliente no paga y no hay cuotas, se marca `rejected`. El
 * `ValidationPipe` global corre con `whitelist: true` +
 * `forbidNonWhitelisted: true` (ver `main.ts`), así que enviar `credit_amount`
 * produce un 400 en validación en vez de colarse hasta el servicio. La columna
 * `dispatch_route_stops.credit_amount` sigue en el schema (siempre 0) porque
 * retirarla exigiría una migración destructiva; no es input ni output del settle.
 *
 * `result` acepta `delivered`, `partial` (QUI-1127), `rejected` y `released`.
 * `partial` exige `partial_items` (lo NO entregado, por línea) y, si la parada no
 * está prepagada, `partial_collection_mode`; ver `RouteFlowService.prepareSettle`.
 *
 * Ojo con el nivel: la restricción es por PARADA. Una RUTA sí cierra
 * normalmente con unas paradas entregadas y otras rechazadas o liberadas — no
 * lograr entregar todo no es un error.
 */
export class SettleStopDto {
  @IsEnum(dispatch_route_stop_result_enum, {
    message: 'result debe ser: delivered, partial, rejected o released',
  })
  result: dispatch_route_stop_result_enum;

  @IsOptional()
  @Transform(({ value }) =>
    value === null || value === undefined || value === ''
      ? 0
      : Number(value),
  )
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  collected_amount?: number = 0;

  @IsOptional()
  @Transform(({ value }) =>
    value === null || value === undefined || value === ''
      ? 0
      : Number(value),
  )
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  anticipo_amount?: number = 0;

  @IsOptional()
  @Transform(({ value }) =>
    value === null || value === undefined || value === ''
      ? 0
      : Number(value),
  )
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  change_amount?: number = 0;

  @IsOptional()
  @Transform(({ value }) =>
    value === null || value === undefined || value === ''
      ? 0
      : Number(value),
  )
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  withholding_amount?: number = 0;

  @IsOptional()
  @IsObject()
  withholding_breakdown?: {
    retefuente?: number;
    reteiva?: number;
    reteica?: number;
  };

  /**
   * Obligatorio cuando se recibió dinero: sin él quedaba como efectivo, en Caja,
   * aunque hubiera entrado al banco.
   */
  @ValidateIf((dto: SettleStopDto) => !!dto.payment_method || collectsMoney(dto))
  @IsString({ message: STOP_METHOD_MISSING })
  @Matches(/\S/, { message: STOP_METHOD_MISSING })
  @MaxLength(40)
  payment_method?: string;

  /**
   * QUI-1376 — the customer paid with more than one method: amount of each one.
   * Must add up to `collected_amount`; `payment_method` is then ignored.
   */
  @IsOptional()
  @ValidateNested()
  @Type(() => StopPaymentBreakdownDto)
  payment_breakdown?: StopPaymentBreakdownDto;

  @IsOptional()
  @IsString()
  notes?: string;

  /**
   * Motivo del rechazo. Se guarda en `dispatch_route_stop_history.reason`, el
   * mismo campo que usa la liberación. Opcional en la liquidación manual; la
   * carga con IA lo exige para rechazar.
   */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;

  /**
   * QUI-1127 — lines NOT delivered (only with `result: 'partial'`). Sending it
   * with another result is a 400 (`DISPATCH_ROUTE_PARTIAL_INVALID`).
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => PartialStopItemDto)
  partial_items?: PartialStopItemDto[];

  /**
   * QUI-1127 — what is collected on a partial stop: the whole order amount
   * (`full`) or only the delivered items (`delivered_only`). Required when the
   * stop is partial and not prepaid.
   */
  @IsOptional()
  @IsEnum(dispatch_route_partial_collection_enum, {
    message: 'partial_collection_mode debe ser: full o delivered_only',
  })
  partial_collection_mode?: dispatch_route_partial_collection_enum;
}
