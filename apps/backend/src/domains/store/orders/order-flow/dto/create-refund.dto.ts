import { Type } from 'class-transformer';
import {
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

export const REFUND_TIP_MODES = ['full', 'amount', 'none'] as const;
export type RefundTipMode = (typeof REFUND_TIP_MODES)[number];

export class CreateRefundItemDto {
  @IsInt()
  order_item_id: number;

  @IsInt()
  @Min(1)
  quantity: number;

  /**
   * QUI-1376 — de `quantity`, cuántas ya habían vuelto con la ruta de despacho.
   * Solo hace falta cuando el resumen trae `route_return`; sin él, se toman
   * primero las que volvieron con la ruta.
   */
  @IsOptional()
  @IsInt()
  @Min(0)
  route_returned_quantity?: number;

  @IsIn(['restock', 'write_off', 'no_return'])
  inventory_action: 'restock' | 'write_off' | 'no_return';

  @IsOptional()
  @IsInt()
  location_id?: number;

  @IsOptional()
  @IsString()
  reason?: string;

  // REFUND OVERHAUL — bank_account_id es OPCIONAL y se persiste como
  // metadata de auditoría en refund_items.bank_account_id. La ejecución del
  // refund con refund_method='bank_transfer' no exige una cuenta destino a
  // nivel de DTO; la responsabilidad de seleccionar/capturar la cuenta
  // destino es del flujo operativo (no del contrato HTTP).
  @IsOptional()
  @IsInt()
  bank_account_id?: number;
}

export class CreateRefundDto {
  @IsArray()
  @ArrayUnique((item: CreateRefundItemDto) => item?.order_item_id, {
    message: 'Each order_item_id must appear only once in items',
  })
  @ValidateNested({ each: true })
  @Type(() => CreateRefundItemDto)
  items: CreateRefundItemDto[];

  @IsBoolean()
  include_shipping: boolean;

  /**
   * QUI-1293 / QUI-1300 — compatibilidad con clientes anteriores: si llega
   * `include_tip: true` sin `tip_mode`, el servidor devuelve la propina
   * pendiente completa (nunca proporcional). Sin `tip_mode` ni `include_tip`,
   * no se devuelve propina.
   */
  @IsOptional()
  @IsBoolean()
  include_tip?: boolean;

  /**
   * QUI-1300 — modo de devolución de propina:
   * - `full`: toda la propina pendiente por devolver (acotada a lo cobrado).
   * - `amount`: valor explícito en pesos enteros (`tip_amount`).
   * - `none`: no devolver propina.
   */
  @IsOptional()
  @IsIn(REFUND_TIP_MODES)
  tip_mode?: RefundTipMode;

  /**
   * QUI-1300 — valor de propina a devolver cuando `tip_mode === 'amount'`.
   * El servidor valida pesos enteros, > 0 y <= propina pendiente (y dentro de
   * lo cobrado) bajo candado en transacción.
   */
  @IsOptional()
  @IsNumber({}, { message: 'El valor de la propina debe ser un número válido' })
  tip_amount?: number;

  @IsIn(['original_payment', 'cash', 'bank_transfer', 'store_credit'])
  refund_method: string;

  @IsString()
  @MaxLength(500)
  reason: string;

  /**
   * QUI-1359 — la persona sabe que Wompi ya anuló un pago de esta venta y aun así
   * devuelve dinero por otro medio. Sin esto, el servidor lo rechaza
   * (`REFUND_PAYMENT_VOIDED_001`). No cambia nada si no hay un pago anulado.
   */
  @IsOptional()
  @IsBoolean()
  confirm_voided_payment?: boolean;

  @IsOptional()
  @IsString()
  notes?: string;
}
