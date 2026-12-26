import {
  IsString,
  IsNumber,
  IsInt,
  IsOptional,
  IsIn,
  IsArray,
  ArrayMinSize,
  ArrayMaxSize,
  IsBoolean,
  ValidateNested,
  ValidateIf,
  IsDateString,
  MaxLength,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';
import { CreateInvoiceNoteItemDto } from './create-invoice-note-item.dto';
import {
  DIAN_CREDIT_NOTE_CONCEPTS,
  DIAN_CREDIT_NOTE_CONCEPT_LABELS,
  DIAN_DEBIT_NOTE_CONCEPTS,
  DIAN_DEBIT_NOTE_CONCEPT_LABELS,
} from '../../providers/dian-direct/constants/dian-note-concepts';

/**
 * Los códigos válidos y el texto del error, derivados del MISMO catálogo que
 * emite el XML. Escribir la lista a mano en el mensaje es como se desincroniza
 * un mensaje de error de su validación.
 *
 * `@IsIn` y no `@IsEnum([...])`: `@IsEnum` con un arreglo produce «must be one
 * of the following values: 0,1,2,3,4» —los ÍNDICES, no los valores—, que es un
 * mensaje que miente. El repo ya migró 60 DTOs por esa razón.
 */
const CREDIT_NOTE_CONCEPT_CODES = Object.values(
  DIAN_CREDIT_NOTE_CONCEPTS,
) as string[];
const DEBIT_NOTE_CONCEPT_CODES = Object.values(
  DIAN_DEBIT_NOTE_CONCEPTS,
) as string[];

function conceptListMessage(
  labels: Readonly<Record<string, string>>,
  document_label: string,
): string {
  const catalog = Object.entries(labels)
    .map(([code, label]) => `«${code}» ${label}`)
    .join(', ');
  return (
    `note_concept_code no es un concepto DIAN válido para una ${document_label}. ` +
    `Valores admitidos: ${catalog}.`
  );
}

/**
 * Mensaje del piso de `related_invoice_id` (M, auditoría post-F.5).
 *
 * F.5 (`e7a7fffea`) blindó las siete FK numéricas de `create-invoice.dto.ts`
 * con `@IsInt`+`@Min(1)` vía `foreignKeyFloorMessage`, pero ese helper asume
 * un campo OPCIONAL («omite el campo si no aplica») y aquí no lo es: una nota
 * crédito/débito siempre ajusta una factura existente, así que
 * `related_invoice_id` es obligatorio en ambos DTOs de este archivo. Antes de
 * este fix sólo llevaba `@IsNumber()`, así que un `1.5` no daba el 400 en
 * español de las otras siete FK sino el genérico `SYS_INVALID_FIELD_VALUE_001`
 * del filtro global — sin daño de dato, porque `credit-notes.service.ts`
 * resuelve la fila con `findFirst` antes de gastar el consecutivo y usa
 * `related_invoice.id`, nunca el crudo del DTO — pero sí una asimetría de
 * mensaje frente a las siete FK que sí reciben el error específico.
 */
const relatedInvoiceFloorMessage = (document_label: string): string =>
  `related_invoice_id debe ser un número entero: los ids de factura no tienen ` +
  `fracciones. El mínimo es 1 porque es el id de la factura que esta ${document_label} ` +
  `ajusta — un 0 o un negativo no identifica ninguna factura, y sin ese vínculo el ` +
  'documento no es válido ante la DIAN.';

export class CreateCreditNoteDto {
  /** Piso: ver `relatedInvoiceFloorMessage`. */
  @IsNumber()
  @IsInt({
    message:
      'related_invoice_id debe ser un número entero: los ids de factura no tienen fracciones.',
  })
  @Type(() => Number)
  @Min(1, {
    message: relatedInvoiceFloorMessage('nota crédito'),
  })
  related_invoice_id: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;

  /**
   * CP-REFUND-FLOW-REDESIGN paso 7 — NC guiada por reembolso.
   *
   * Id del `refunds` que esta nota acredita. Opcional y sólo en la NOTA
   * CRÉDITO (el débito aumenta el valor de la factura, no acredita
   * devoluciones): cuando viene, el servicio deriva las líneas de
   * `refund_items` (mapeo ADR-03 del order-details, movido a backend),
   * persiste `invoices.refund_id` y escribe el puente por línea en
   * `credit_note_refund_items`.
   *
   * Reglas que el servicio impone (aquí sólo viaja el id):
   *   · `related_invoice_id` sigue siendo obligatorio y pasa la misma
   *     puerta de tipos corregibles — la NC corrige la FACTURA, el refund
   *     sólo aporta las líneas.
   *   · El refund debe pertenecer a la orden de la factura que se corrige.
   *   · No se combina con `items` explícitos: guiada o manual, no mezcla.
   */
  @ValidateIf((_object, value) => value !== undefined)
  @IsInt({
    message:
      'refund_id debe ser un número entero: los ids de reembolso no tienen fracciones.',
  })
  @Type(() => Number)
  @Min(1, {
    message:
      'refund_id debe ser un número entero mínimo 1: es el id del reembolso que esta nota crédito acredita — un 0 o un negativo no identifica ningún reembolso.',
  })
  refund_id?: number;

  /**
   * Concepto de corrección DIAN — `cac:DiscrepancyResponse/cbc:ResponseCode`.
   * '1' devolución parcial · '2' anulación · '3' rebaja o descuento ·
   * '4' ajuste de precio · '5' otros (Anexo Técnico 1.9, tabla 13.2.4).
   *
   * OPCIONAL, no obligatorio, y eso es deliberado: exigirlo rompería a todo
   * cliente de la API que hoy crea notas sin él. Ausente ⇒ el builder emite '2',
   * el literal que escribía antes de que este campo existiera.
   *
   * Es el DATO ESTRUCTURADO. `reason` sigue llevando la prosa que termina en
   * `cbc:Description`; los dos viajan, no se sustituyen.
   */
  @IsOptional()
  @IsIn(CREDIT_NOTE_CONCEPT_CODES, {
    message: conceptListMessage(
      DIAN_CREDIT_NOTE_CONCEPT_LABELS,
      'nota crédito',
    ),
  })
  note_concept_code?: string;

  /**
   * Fecha de emisión de la nota. Opcional: cuando no viene, el servicio la
   * resuelve como HOY en el huso horario de la tienda.
   *
   * Exigirla obligaba al frontend a derivar una fecha fiscal en el navegador,
   * que es justo de donde salen los desfases de un día. El modal de notas nunca
   * la capturó, así que el campo obligatorio sólo producía un 400.
   */
  @IsOptional()
  @IsDateString()
  issue_date?: string;

  @IsOptional()
  @IsString()
  @MaxLength(10)
  currency?: string;

  // F.6 — «el mismo análisis» que `description` en `create-invoice.dto.ts`:
  // este campo viajaba SIN techo. El Anexo Técnico 1.9 sí le pone uno a
  // `cbc:Note` de nota crédito/débito —reglas CAD11/DAD11— en 5000
  // caracteres, y `invoice_items`/`invoices` no tienen una columna que lo
  // limite antes: sin este `@MaxLength` un texto más largo llega tal cual al
  // XML y la DIAN lo rechaza DESPUÉS de consumir el consecutivo.
  @IsOptional()
  @IsString()
  @MaxLength(5000, {
    message:
      'notes no puede superar 5000 caracteres (Anexo Técnico DIAN 1.9, reglas CAD11/DAD11 para cbc:Note de nota crédito/débito).',
  })
  notes?: string;

  /**
   * Líneas de la nota. Opcional: sin ellas la nota es TOTAL y el servicio copia
   * las líneas de la factura que corrige, que es el caso más común (anulación)
   * y el único que la UI ofrece hoy.
   */
  @ValidateIf((_object, value) => value !== undefined)
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => CreateInvoiceNoteItemDto)
  items?: CreateInvoiceNoteItemDto[];

  /**
   * Explicit provenance for refund-derived lines. This map is accepted only
   * for refund-guided credit notes; it never accepts tax or price snapshots.
   */
  @ValidateIf((_object, value) => value !== undefined)
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => RefundNoteItemSourceDto)
  refund_item_sources?: RefundNoteItemSourceDto[];

  @ValidateIf((_object, value) => value !== undefined)
  @IsInt()
  @Min(1)
  shipping_source_invoice_item_id?: number;

  /**
   * QUI-1370 — sólo en la nota manual: qué respondió la persona sobre cada
   * reembolso que ya tenía la venta. `is_included: false` en todos = «Es otra
   * devolución». Vacío = la pantalla consultó y la venta no tenía reembolsos.
   * Ausente = no se preguntó, y la contabilidad compara por producto y
   * unidades. No se combina con `refund_id`.
   */
  @ValidateIf((_object, value) => value !== undefined)
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => RefundAnswerDto)
  refund_answers?: RefundAnswerDto[];

  /**
   * QUI-1383 — devolución de una entrega parcial en ruta que esta nota corrige.
   * Las líneas, cantidades e impuestos los pone el servidor con lo que volvió:
   * lo que venga en `items` no cuenta. No se combina con `refund_id`.
   */
  @ValidateIf((_object, value) => value !== undefined)
  @Type(() => Number)
  @IsInt()
  @Min(1)
  return_dispatch_note_id?: number;

  /**
   * La persona confirmó que estas unidades son otras, aunque ya hay una nota sin
   * aceptar por las mismas unidades de una entrega parcial. Sin esto, 409
   * `INVOICING_RETURN_NOTE_005`.
   */
  @IsOptional()
  @IsBoolean()
  confirm_repeated_units?: boolean;
}

export class RefundAnswerDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  refund_id!: number;

  @IsBoolean()
  is_included!: boolean;
}

export class RefundNoteItemSourceDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  refund_item_id!: number;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  source_invoice_item_id!: number;
}

export class CreateDebitNoteDto {
  /** Piso: ver `relatedInvoiceFloorMessage`. */
  @IsNumber()
  @IsInt({
    message:
      'related_invoice_id debe ser un número entero: los ids de factura no tienen fracciones.',
  })
  @Type(() => Number)
  @Min(1, {
    message: relatedInvoiceFloorMessage('nota débito'),
  })
  related_invoice_id: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;

  /**
   * Concepto de corrección DIAN — `cac:DiscrepancyResponse/cbc:ResponseCode`.
   * '1' intereses · '2' gastos por cobrar · '3' cambio del valor · '4' otro
   * (Anexo Técnico 1.9, tabla 13.2.5).
   *
   * OJO: el catálogo de la nota DÉBITO es DISTINTO del de la nota crédito y
   * tiene cuatro filas, no cinco. Un '5' es válido en una nota crédito
   * («Otros») y no existe en una nota débito; por eso cada DTO valida contra su
   * propia lista y no contra una unión de las dos.
   *
   * Ausente ⇒ el builder emite '2', el literal histórico.
   */
  @IsOptional()
  @IsIn(DEBIT_NOTE_CONCEPT_CODES, {
    message: conceptListMessage(DIAN_DEBIT_NOTE_CONCEPT_LABELS, 'nota débito'),
  })
  note_concept_code?: string;

  /**
   * Fecha de emisión de la nota. Opcional: cuando no viene, el servicio la
   * resuelve como HOY en el huso horario de la tienda.
   *
   * Exigirla obligaba al frontend a derivar una fecha fiscal en el navegador,
   * que es justo de donde salen los desfases de un día. El modal de notas nunca
   * la capturó, así que el campo obligatorio sólo producía un 400.
   */
  @IsOptional()
  @IsDateString()
  issue_date?: string;

  @IsOptional()
  @IsString()
  @MaxLength(10)
  currency?: string;

  // F.6 — «el mismo análisis» que `description` en `create-invoice.dto.ts`:
  // este campo viajaba SIN techo. El Anexo Técnico 1.9 sí le pone uno a
  // `cbc:Note` de nota crédito/débito —reglas CAD11/DAD11— en 5000
  // caracteres, y `invoice_items`/`invoices` no tienen una columna que lo
  // limite antes: sin este `@MaxLength` un texto más largo llega tal cual al
  // XML y la DIAN lo rechaza DESPUÉS de consumir el consecutivo.
  @IsOptional()
  @IsString()
  @MaxLength(5000, {
    message:
      'notes no puede superar 5000 caracteres (Anexo Técnico DIAN 1.9, reglas CAD11/DAD11 para cbc:Note de nota crédito/débito).',
  })
  notes?: string;

  /**
   * Líneas de la nota. Opcional: sin ellas la nota es TOTAL y el servicio copia
   * las líneas de la factura que corrige, que es el caso más común (anulación)
   * y el único que la UI ofrece hoy.
   */
  @ValidateIf((_object, value) => value !== undefined)
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => CreateInvoiceNoteItemDto)
  items?: CreateInvoiceNoteItemDto[];
}
