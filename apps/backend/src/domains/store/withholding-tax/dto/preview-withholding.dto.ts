import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Min,
  ValidateNested,
} from 'class-validator';

/**
 * QUI-576 — Una línea (o un grupo de líneas) del carrito para el preview de
 * la retención sufrida POR TIPO DE OPERACIÓN. Mismo contrato que
 * `SufferedOperationItem` de `WithholdingFlowService.resolveSufferedByOperation`,
 * así el preview del POS agrupa bienes y servicios igual que el cobro.
 */
export class PreviewWithholdingItemDto {
  /** `products.product_type`; sólo `'service'` cuenta como servicio. */
  @IsOptional()
  @IsString()
  product_type?: string | null;

  /** Base neta (sin impuesto) de la línea o el grupo. */
  @IsNumber()
  @Min(0)
  base: number;

  /** Impuesto de la línea o el grupo (alimenta reteIVA). */
  @IsOptional()
  @IsNumber()
  @Min(0)
  ivaAmount?: number;
}

/**
 * Preview-only payload for the withholding resolver. Mirrors the params the
 * FLOW layer feeds into {@link WithholdingFlowService.resolvePracticed} /
 * {@link WithholdingFlowService.resolveSuffered}, minus the tenant context
 * (organization_id / store_id) which the service derives from the request
 * context — never from the client.
 *
 * No persistence happens for a preview; this DTO never reaches
 * `persistWithholdingLines`.
 */
export class PreviewWithholdingDto {
  /**
   * Legal role of the operation:
   *  - 'practiced' → tenant buys (POP) and may withhold a supplier.
   *  - 'suffered'  → tenant sells (POS) and a customer may withhold it.
   */
  @IsIn(['practiced', 'suffered'])
  role: 'practiced' | 'suffered';

  /** Counterparty supplier (only for role='practiced'). */
  @IsOptional()
  @IsInt()
  supplier_id?: number;

  /** Counterparty customer (only for role='suffered'). */
  @IsOptional()
  @IsInt()
  customer_id?: number;

  /** Operation subtotal the withholding base is computed from. */
  @IsNumber()
  base: number;

  /** Operation IVA amount (drives reteiva when applicable). */
  @IsOptional()
  @IsNumber()
  ivaAmount?: number;

  /** Fiscal year for the UVT lookup; defaults to the current year. */
  @IsOptional()
  @IsInt()
  year?: number;

  /**
   * Fecha civil del documento ('YYYY-MM-DD'): fija la UVT y la versión de la
   * tabla oficial (QUI-1208). Sin ella rige hoy.
   */
  @IsOptional()
  @IsString()
  on_date?: string;

  /**
   * Sólo para `role='suffered'`: `products.product_type` de lo vendido en
   * este preview (`'physical' | 'service' | 'prepared'`, etc). Decide si la
   * retención se resuelve como bien o como servicio
   * (`WithholdingFlowService.resolveSufferedByOperation`). Ausente → cuenta
   * como bien (`purchase`), igual que una línea sin producto o `prepared`.
   * El cart del POS/POP hoy resuelve un único agregado por preview; una
   * venta mixta necesita un preview por grupo (fuera de alcance de este DTO).
   */
  @IsOptional()
  @IsString()
  product_type?: string;

  /**
   * QUI-576 — Sólo para `role='suffered'`: desglose por línea/grupo. Cuando
   * viene, el preview resuelve bienes y servicios por separado, igual que el
   * cobro del POS (que cobra el neto con esta misma retención), y se ignoran
   * `base`/`ivaAmount`/`product_type` sueltos. Ausente → un solo grupo
   * (comportamiento histórico).
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => PreviewWithholdingItemDto)
  items?: PreviewWithholdingItemDto[];
}
