import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type, Transform } from 'class-transformer';
import { tax_type_enum } from '@prisma/client';
import {
  IsValidFreightAndTax,
  PURCHASE_ORDER_CREATE_ITEMS_MAX,
  PurchaseOrderItemTaxDto,
  SHIPPING_COST_ALLOCATIONS,
  ShippingCostAllocation,
  toOptionalBoolean,
  toOptionalNumber,
} from './create-purchase-order.dto';

/** Allowed fiscal tax classifications for a preview line (F1 IVA lifecycle). */
const TAX_TYPE_VALUES = Object.values(tax_type_enum) as string[];

export class CostPreviewItemDto {
  @IsInt()
  @Min(1)
  product_id: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  product_variant_id?: number;

  // Fracción admitida (3 decimales) a propósito: la vista previa muestra el
  // efecto de una cantidad fraccionaria ANTES de convertirla a unidades de
  // stock. La CREACIÓN exige entero (`PurchaseOrderItemDto.quantity`) porque
  // `quantity_ordered` es `Int` en Prisma.
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0.001)
  quantity: number;

  /**
   * Gross unit cost the operator typed on the line. F1 derives the NET cost
   * from this using `tax_rate` + the effective `prices_include_tax` mode, so
   * the preview mirrors what `create`/`receive` will persist.
   */
  // QUI-855 — piso 0, no 0.01: una línea de BONIFICACIÓN (mercancía que el
  // proveedor regala) entra con precio 0 y la vista previa debe simularla.
  @IsNumber()
  @Min(0)
  unit_cost: number;

  /**
   * QUI-661 — descuento comercial de la línea. La vista previa tiene que
   * recibirlo o el margen que muestra se calcula contra un costo que la orden
   * nunca va a tener. El servicio ya lo leía por cast; sin declararlo acá,
   * `forbidNonWhitelisted` devolvía 400 y ese código era inalcanzable.
   */
  @Transform(toOptionalNumber)
  @IsNumber()
  @Min(0)
  @Max(100)
  @IsOptional()
  discount_percentage?: number;

  /** QUI-661 — descuento de línea como monto. Gana sobre el porcentaje. */
  @Transform(toOptionalNumber)
  @IsNumber()
  @Min(0)
  @IsOptional()
  discount_amount?: number;

  /** F1: line tax rate (percentage, e.g. 19 for 19%). */
  @Transform(toOptionalNumber)
  @IsNumber()
  @Min(0)
  @Max(100)
  @IsOptional()
  tax_rate?: number;

  /** F1: line tax type (iva | inc | ...). Defaults to iva. */
  @IsIn(TAX_TYPE_VALUES)
  @IsOptional()
  tax_type?: string;

  /** F1: per-line override of the header `prices_include_tax` (mixed invoices). */
  @Transform(toOptionalBoolean)
  @IsBoolean()
  @IsOptional()
  prices_include_tax?: boolean;

  /** QUI-855 — multi-impuesto por línea. */
  @IsArray()
  @ArrayMaxSize(4)
  @ValidateNested({ each: true })
  @Type(() => PurchaseOrderItemTaxDto)
  @IsOptional()
  taxes?: PurchaseOrderItemTaxDto[];

  /**
   * QUI-978 — unidad de compra de la línea (la que eligió el comprador, p. ej.
   * kg). La recepción la sella en el producto ANTES de convertir; la vista
   * previa tiene que convertir con la misma o muestra el costo del kilo como
   * costo del gramo (margen −99,9 %).
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  purchase_uom_id?: number;

  /** QUI-978 — unidad de inventario de la línea (p. ej. g). */
  @IsOptional()
  @IsInt()
  @Min(1)
  stock_uom_id?: number;
}

export class CostPreviewDto {
  @IsInt()
  @Min(1)
  @IsValidFreightAndTax()
  location_id: number;

  /** F1: dominant invoice tax mode. true = the entered unit_cost already includes tax. */
  @Transform(toOptionalBoolean)
  @IsBoolean()
  @IsOptional()
  prices_include_tax?: boolean;

  /**
   * QUI-661 — descuento general de la factura. Viaja acá para que la vista
   * previa reciba EXACTAMENTE las mismas entradas que la creación y la
   * recepción: mientras no lo aceptara, la simulación y la orden partían de
   * bases distintas y el operador aprobaba una cifra que no se podía reproducir.
   */
  @Transform(toOptionalNumber)
  @IsNumber()
  @Min(0)
  @IsOptional()
  discount_amount?: number;

  /**
   * Flete de la factura. Dos decimales OBLIGATORIOS: la columna que lo recibe
   * es `Decimal(12,2)` y PostgreSQL y JavaScript no redondean igual el tercero.
   */
  @Transform(toOptionalNumber)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @IsOptional()
  shipping_cost?: number;

  /** Cómo se imputa el flete: `prorate` capitaliza al costo, `expense` no. */
  @IsIn(SHIPPING_COST_ALLOCATIONS as unknown as string[])
  @IsOptional()
  shipping_cost_allocation?: ShippingCostAllocation;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(PURCHASE_ORDER_CREATE_ITEMS_MAX)
  @ValidateNested({ each: true })
  @Type(() => CostPreviewItemDto)
  items: CostPreviewItemDto[];
}
