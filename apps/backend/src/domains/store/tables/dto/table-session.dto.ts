import {
  ArrayMaxSize,
  ArrayMinSize,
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
import { Type, Transform } from 'class-transformer';
import { PosOptionNoteDto } from '../../payments/dto/create-pos-payment.dto';
import {
  IsSellerCode,
  normalizeSellerCodeInput,
} from '../../sellers/seller-code.util';

/**
 * DTO to open a new table session.
 *
 * Restaurant Suite — Fase E. The server creates a draft order via the
 * existing `OrdersService.create` (state='draft') and links it to a new
 * `table_sessions` row. The `opened_by` is taken from the request context.
 */
export class OpenTableSessionDto {
  @IsInt()
  @Type(() => Number)
  @Min(1)
  table_id!: number;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(1)
  guest_count?: number;

  /**
   * Optional customer to bind to the draft order. The retail OrderFlow
   * can hold a draft order for an anonymous table; in that case omit it.
   * If you do not pass it, server falls back to a configurable default
   * customer or to the user who opened the session.
   */
  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(1)
  customer_id?: number;

  /**
   * QUI-737 (B.4) — Alias de venta con mesa (FB-21 aprobado): el alias aplica
   * también a mesas. Mutuamente excluyente con `customer_id`.
   *
   * QUI-1316 — es un nombre breve de referencia («Señora de rojo»): se recorta
   * y se limita a 40 caracteres ya recortado. `@Transform` colapsa el texto en
   * blanco a `undefined` para que no cuente como alias en la regla de cliente.
   */
  @IsOptional()
  @IsString()
  @MaxLength(40)
  @Transform(({ value }) => {
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    return trimmed === '' ? undefined : trimmed;
  })
  customer_alias?: string;

  /**
   * QUI-1284 · Código de vendedor digitado al guardar la cuenta desde el POS.
   * Lo resuelve el servidor; sin código, el vendedor es quien abre la mesa.
   */
  @Transform(normalizeSellerCodeInput)
  @IsOptional()
  @IsSellerCode()
  seller_code?: string | null;
}

/**
 * DTO for a single line to add to a draft order. The shape is a strict
 * subset of `CreateOrderItemDto` to keep the open-table flow simple.
 */
export class TableSessionAddItemDto {
  @IsInt()
  @Type(() => Number)
  @Min(1)
  product_id!: number;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(1)
  product_variant_id?: number;

  @IsInt()
  @Type(() => Number)
  @Min(1)
  quantity!: number;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  @Min(1)
  price_tier_id?: number;

  /**
   * QUI-653 — el plato se empaca y el cliente se lo lleva, aunque siga
   * perteneciendo al pedido y a la cuenta de esta mesa. El resultado es un
   * pedido mixto: parte se consume en la mesa, parte se lleva.
   *
   * NO se reinterpreta `orders.delivery_type`: es order-level y cambiarlo metria
   * la orden en los flujos de remision, donde no tiene nada que hacer.
   */
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  is_takeaway?: boolean;

  /**
   * QUI-655 — insumos que el cliente pidio SIN, capturados al tomar el pedido.
   *
   * Es LA INTENCION, no el consumo: se registra lo que el mesero marco al agregar
   * el plato ("sin papas"), y el KDS lo muestra tachado para que el cocinero lo
   * vea sin tener que leer una nota. El consumo real se decide al confirmar en
   * cocina, y puede diferir — esa diferencia es dato de auditoria.
   *
   * Opcional por diseno: los tres caminos de captura convergen en el modal de
   * cocina y ninguno es obligatorio.
   */
  @IsOptional()
  @IsArray()
  @IsInt({ each: true })
  @Type(() => Number)
  excluded_component_ids?: number[];

  /**
   * Nota libre del mesero por línea ("sin cebolla", "término medio",
   * "salsa aparte"). El KDS la muestra pegada al ítem y se imprime en
   * el ticket de cocina. NO es la misma dimensión que
   * `excluded_component_ids` (esa es intención estructurada sobre el
   * BOM); esta es prosa corta escrita al pedir.
   *
   * Tope de 200 caracteres (no 500) por el medio físico: el ticket
   * de cocina se imprime en papel térmico de 58 u 80 mm y el cocinero
   * la lee de reojo. Una nota de 500 caracteres no cabe y no se
   * lee; 200 es generoso para "sin cebolla, término medio, salsa
   * aparte".
   *
   * Cadena vacía se normaliza a NULL aguas abajo (en el create del
   * service): un '' guardado como nota pinta un espacio vacío en el
   * ticket y el cocinero ve "hay nota" sin contenido — peor que no
   * tenerla.
   *
   * El mismo DTO lo consume `ecommerce-tables.service.ts:528`
   * (camino del comensal pidiendo desde el QR de la mesa). Declarar
   * `notes` aquí es lo que queremos: el comensal puede pedir
   * "sin cebolla" desde su teléfono. Si ese create no persiste
   * `notes`, es bug del comensal, no del DTO.
   */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  notes?: string;

  /**
   * QUI-999: the cashier's choice for a producible line with stock ("Cajero
   * elige"): `stock` (default) or `production`. The server honors it only where
   * the matrix lets the cashier pick; elsewhere it is ignored.
   */
  @IsOptional()
  @IsIn(['stock', 'production'])
  fulfillment_destination?: 'stock' | 'production';

  /**
   * QUI-1277 — adiciones elegidas (ids de `product_options`). El servidor
   * valida las reglas del grupo y calcula el precio, igual que en caja.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsInt({ each: true })
  @Type(() => Number)
  option_ids?: number[];

  /** Notas por adición, paralelas a `option_ids` (mismo contrato que la caja). */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => PosOptionNoteDto)
  option_notes?: PosOptionNoteDto[];
}

/**
 * DTO to move an open check from one table to another ("Cambiar de mesa").
 *
 * Restaurant Suite — cambio de mesa. Both ids are physical tables; the
 * cross-field rule (source !== target) is validated in
 * `TableSessionsService.transferSession` (400), not here, because
 * class-validator cannot compare two sibling fields.
 */
export class TransferTableSessionDto {
  @IsInt()
  @Type(() => Number)
  @Min(1)
  source_table_id!: number;

  @IsInt()
  @Type(() => Number)
  @Min(1)
  target_table_id!: number;
}

/** Open a new session for an existing order without reopening its closed history. */
export class ReassignTableSessionDto {
  @IsInt()
  @Type(() => Number)
  @Min(1)
  order_id!: number;

  @IsInt()
  @Type(() => Number)
  @Min(1)
  target_table_id!: number;
}

/**
 * Hotfix «asignar mesa desde el detalle de la orden»: pasa una orden abierta
 * (cualquier canal) a consumo en el local sobre una mesa disponible.
 * `expected_shipping_cost` y `expected_grand_total` son el envío y el total
 * que la persona vio en la confirmación: si cambiaron entretanto, el
 * servidor responde 409 en vez de aplicar montos distintos a los mostrados.
 */
export class AssignOrderToTableDto {
  @IsInt()
  @Type(() => Number)
  @Min(1)
  order_id!: number;

  @IsInt()
  @Type(() => Number)
  @Min(1)
  target_table_id!: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  expected_shipping_cost?: number;

  /**
   * Total que la persona vio en la confirmación («nuevo total $Y» o «el
   * total no cambia»). Si cambió (platos agregados o cancelados), 409.
   */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  expected_grand_total?: number;
}

/**
 * DTO to add a batch of items to an existing open table session.
 *
 * The server appends the items to the draft order and updates the
 * `subtotal_amount`/`grand_total` accordingly. Stock reservation is
 * intentionally NOT performed here for `prepared` items — the consume
 * happens at fire-to-kitchen (Fase D).
 */
export class AddItemsToTableSessionDto {
  @IsArray()
  @ArrayMinSize(1)
  // F-094 punto 3 — sin cota, un comensal anónimo con token de mesa válido
  // (@OptionalAuth) puede POSTear un array sin límite: cada línea abre su
  // propia conexión de tasas dentro de la `$transaction` (ver
  // `TableSessionsService.addItems`), y con `L` grande se agota el
  // `timeout` de la transacción antes que el pool. 100 cubre con margen
  // cualquier pedido real de mesa (el POS retail usa el mismo tope en
  // `bulk-orders.dto.ts`/`batch-create-adjustments.dto.ts`).
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => TableSessionAddItemDto)
  items!: TableSessionAddItemDto[];
}

/**
 * DTO to update notes on a single item of an open table check.
 */
export class UpdateOrderItemNotesDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  notes?: string;
}

/**
 * QUI-898 — DTO para las notas informales de la sesión de mesa (texto libre).
 * Vacío o null limpia la nota.
 */
export class UpdateTableSessionInformalNotesDto {
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  informal_notes?: string | null;

  /**
   * QUI-1032 — versión de la nota que el cliente leyó (la que vino en el
   * `TableSessionView`). Si el servidor ya está en otra versión, el guardado
   * se rechaza con 409 en vez de pisar la nota del otro mesero.
   *
   * Opcional por compatibilidad: sin ella se conserva el comportamiento de
   * antes (última escritura gana), así una pestaña vieja no queda bloqueada.
   */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  expected_version?: number;
}
