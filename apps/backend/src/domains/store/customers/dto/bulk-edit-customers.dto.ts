import { applyDecorators } from '@nestjs/common';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsNumber,
  IsISO8601,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import {
  persona_type_enum,
  tax_regime_enum,
  user_state_enum,
} from '@prisma/client';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { FiscalResponsibilityInCatalogRule } from '../../../../common/validators/fiscal-responsibility.validator';
import { QueryBoolean } from '@common/decorators/query-boolean.decorator';
import { DOCUMENT_TYPE_CODES } from '../../../../common/constants/document-types';
import { CRM_CUSTOMER_SOURCES } from '../crm/profile/dto/customer-crm.dto';

// Alias locales, igual que `create-customer.dto.ts`: el DTO habla PascalCase y
// los enums de Prisma siguen en snake_case en el borde.
type PersonaType =
  (typeof persona_type_enum)[keyof typeof persona_type_enum];
type TaxRegime = (typeof tax_regime_enum)[keyof typeof tax_regime_enum];

/**
 * Tope duro de clientes por lote de edición masiva.
 *
 * El `ValidationPipe` global lo aplica vía `@ArrayMaxSize`, y el endpoint de
 * ids-por-filtro reutiliza el mismo número para marcar `capped` en vez de
 * truncar la selección en silencio. 100 es el mismo tope que la edición masiva
 * de productos: cada fila es una transacción propia contra `users` +
 * `store_users` (+ `crm_customer_tags`), y por encima de ese número el coste
 * por lote deja de ser interactivo.
 *
 * Cuando la selección lo supera, el cliente TROCEA (ver
 * `customers-bulk-edit.service.ts` del frontend) y el backend rechaza el lote
 * entero con 400 `SYS_VALIDATION_001` si alguien manda 101 ids de golpe.
 */
export const MAX_BULK_EDIT_CUSTOMER_IDS = 100;

/** Tope de ids que devuelve el endpoint de selección por filtro. */
export const MAX_BULK_CUSTOMER_FILTER_IDS = 1000;

/** Tope de etiquetas por acción (el catálogo de una tienda no llega a tanto). */
export const MAX_BULK_CUSTOMER_TAGS = 50;

/** Tope de segmentos por acción. */
export const MAX_BULK_CUSTOMER_SEGMENTS = 20;

/** Tope de valores dentro de un filtro. */
export const MAX_BULK_CUSTOMER_FILTER_VALUES = 50;

/** «Sin canal», «Sin régimen»… dentro de su filtro. */
export const WITHOUT_FILTER_VALUE = 'none';

/** `any`: basta un valor. `all`: el cliente los cumple todos. */
export const FILTER_MATCHES = ['any', 'all'] as const;
export type FilterMatch = (typeof FILTER_MATCHES)[number];

/** Los archivados nunca entran al panel. */
export const BULK_CUSTOMER_STATES = [
  user_state_enum.active,
  user_state_enum.pending_verification,
  user_state_enum.inactive,
  user_state_enum.suspended,
] as const;

export const MISSING_CONTACT_FIELDS = ['email', 'phone', 'document'] as const;
export type MissingContactField = (typeof MISSING_CONTACT_FIELDS)[number];

/** Estado de una fila dentro de un preview o de una aplicación de lote. */
export type BulkCustomerItemStatus = 'ok' | 'warning' | 'error';

/**
 * Modo de la acción sobre etiquetas CRM.
 *
 * Es `add` / `remove` y NO `replace`: reemplazar el conjunto de etiquetas de N
 * clientes con el mismo conjunto borraría la clasificación particular de cada
 * uno, que es justo el dato que el comercio construyó a mano. `add` y `remove`
 * son idempotentes por fila (añadir una etiqueta que ya estaba o quitar una que
 * no estaba no es un error) y nunca destruyen lo que no se pidió tocar.
 */
export enum BulkCustomerTagActionMode {
  ADD = 'add',
  REMOVE = 'remove',
}

/** Acción de etiquetas del lote. */
export class BulkCustomerTagActionDto {
  @ApiProperty({ enum: BulkCustomerTagActionMode })
  @IsEnum(BulkCustomerTagActionMode, {
    message: 'El modo de etiquetas debe ser add o remove',
  })
  mode: BulkCustomerTagActionMode;

  @ApiProperty({ type: [Number] })
  @IsArray()
  @ArrayNotEmpty({ message: 'Debes seleccionar al menos una etiqueta' })
  @ArrayMaxSize(MAX_BULK_CUSTOMER_TAGS)
  @IsInt({ each: true })
  @Type(() => Number)
  ids: number[];
}

/** Agregar o quitar a mano de segmentos; las reglas del segmento no se tocan. */
export class BulkCustomerSegmentActionDto {
  @ApiProperty({ enum: BulkCustomerTagActionMode })
  @IsEnum(BulkCustomerTagActionMode, {
    message: 'El modo de segmentos debe ser add o remove',
  })
  mode: BulkCustomerTagActionMode;

  @ApiProperty({ type: [Number] })
  @IsArray()
  @ArrayNotEmpty({ message: 'Debes seleccionar al menos un segmento' })
  @ArrayMaxSize(MAX_BULK_CUSTOMER_SEGMENTS)
  @IsInt({ each: true })
  @Type(() => Number)
  ids: number[];
}

export const BULK_CONSENT_DECISIONS = ['grant', 'revoke'] as const;
export type BulkConsentDecision = (typeof BULK_CONSENT_DECISIONS)[number];

/** Mínimo para que «de dónde salió» diga algo. */
export const MIN_CONSENT_ORIGIN_LENGTH = 5;
/** Largo de `crm_consent_events.note`. */
export const MAX_CONSENT_ORIGIN_LENGTH = 200;

/**
 * QUI-1411 — permisos de contacto y de uso de datos.
 *
 * Registrar una autorización exige `origin` (de dónde salió), que queda en el
 * historial de permisos de cada cliente. Retirarla no exige nada.
 */
export class BulkCustomerConsentActionDto {
  /** «Permiso para comunicarnos contigo»: WhatsApp, SMS y correo. */
  @ApiPropertyOptional({ enum: BULK_CONSENT_DECISIONS })
  @IsOptional()
  @IsIn(BULK_CONSENT_DECISIONS)
  contact?: BulkConsentDecision;

  /** «Publicidad inteligente a tu medida». */
  @ApiPropertyOptional({ enum: BULK_CONSENT_DECISIONS })
  @IsOptional()
  @IsIn(BULK_CONSENT_DECISIONS)
  smart_ads?: BulkConsentDecision;

  @ApiPropertyOptional({ maxLength: MAX_CONSENT_ORIGIN_LENGTH })
  @ValidateIf(
    (action: BulkCustomerConsentActionDto) =>
      action.contact === 'grant' ||
      action.smart_ads === 'grant' ||
      (action.origin !== undefined && action.origin !== null),
  )
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString({ message: 'Indica de dónde salió la autorización' })
  @MinLength(MIN_CONSENT_ORIGIN_LENGTH, {
    message: 'Indica de dónde salió la autorización',
  })
  @MaxLength(MAX_CONSENT_ORIGIN_LENGTH)
  origin?: string;
}

/**
 * Subconjunto ESCALAR de `UpdateCustomerDto` habilitado para edición masiva.
 *
 * Cada campo replica los decoradores que tiene en `CreateCustomerDto` (del que
 * `UpdateCustomerDto` es un `PartialType`) para que el lote no acepte valores
 * que la edición individual rechazaría. El `ValidationPipe` global corre con
 * `whitelist: true` y `forbidNonWhitelisted: true`, así que este contrato es
 * CERRADO: cualquier propiedad no declarada aquí devuelve 400.
 *
 * EXCLUIDOS DELIBERADAMENTE (no añadir sin revisar el motivo):
 * - `email`: es único por organización en la práctica (`update()` consulta
 *   `emailEquals` y rechaza duplicados con `SYS_CONFLICT_001`) y además es la
 *   credencial de acceso del cliente al portal. Poner el mismo correo a N
 *   clientes no es una edición: es un conflicto garantizado.
 * - `document_number`, `document_type`, `verification_digit`: identidad fiscal
 *   DIAN. Únicos por tienda (`findByDocumentInOrganization`) y con
 *   aritmética propia (módulo 11 del NIT, coherencia persona/documento). El
 *   mismo documento para N clientes es imposible por definición — el segundo
 *   chocaría.
 * - Direcciones (calle, ciudad, departamento, país): viven en `addresses`, no
 *   en `users`, y cada una es un dato propio del cliente que la facturación
 *   electrónica congela como snapshot del adquiriente (municipio DANE, DV).
 *   Sobrescribir la dirección de N clientes con la misma destruye el dato fiscal
 *   de todos. La edición individual tiene sus propios endpoints de ubicaciones
 *   (`POST /store/customers/:id/locations`, `PATCH /store/addresses/:id`).
 * - Cupo y días de crédito: NO EXISTEN en el modelo de clientes. Lo único que
 *   se llama "crédito" en el esquema es el saldo de notas crédito de
 *   facturación (`invoices.credit_limit_reserved_at`), que es contable y no un
 *   atributo del cliente.
 * - `avatar_url`, `username`, `password`, `main_store_id`, `birth_date`: no son
 *   datos de cliente editables (credenciales / pertenencia). `birth_date` no
 *   existe en `users`: es de huéspedes de hotelería y de empleados, no del
 *   cliente.
 *
 * `bulk-edit-customers.coverage.spec.ts` obliga a decidir si cada opción nueva
 * del cliente va en masa.
 */
export class BulkEditableCustomerChangesDto {
  // ===== Identidad de la persona =====
  /** Vacío = limpiar (`update()` escribe ''). Bloqueado si deja al cliente sin nombre. */
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  first_name?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  last_name?: string | null;

  /** Razón social. Obligatoria de facto cuando `person_type` queda en JURIDICA. */
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(255)
  legal_name?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @Matches(/^[\d+#*\s()-]*$/, {
    message:
      'El teléfono solo puede contener números y los símbolos + # * ( ) -',
  })
  phone?: string | null;

  @ApiPropertyOptional({ enum: persona_type_enum })
  @IsOptional()
  @IsEnum(persona_type_enum, {
    message: "person_type debe ser 'NATURAL' o 'JURIDICA'",
  })
  person_type?: PersonaType | null;

  // ===== Datos fiscales =====
  @ApiPropertyOptional({ enum: tax_regime_enum })
  @IsOptional()
  @IsEnum(tax_regime_enum, {
    message: 'tax_regime debe ser uno de los regímenes tributarios válidos',
  })
  tax_regime?: TaxRegime | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  is_withholding_agent?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(10)
  @Matches(/^\d{2,4}$/, {
    message: 'ciiu_code debe ser un código numérico de 2 a 4 dígitos',
  })
  ciiu_code?: string | null;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @FiscalResponsibilityInCatalogRule()
  fiscal_responsibilities?: string[];

  // ===== Tarifa (store_users.price_tier_id, una por cliente y tienda) =====
  /**
   * Tarifa preferencial del cliente en esta tienda.
   *
   * Semántica de tres estados, idéntica a la del `UpdateCustomerDto`:
   * - ausente ⇒ la tarifa de cada cliente NO se toca;
   * - `null` ⇒ se LIMPIA (queda «Sin tarifa»);
   * - un id ⇒ se ASIGNA a todos los seleccionados, sobrescribiendo la que
   *   tuvieran.
   *
   * No hay add/remove múltiple porque el modelo guarda UN solo valor por
   * cliente y tienda (`schema.prisma:357-368`). El servicio valida que la
   * tarifa exista en la tienda, sea `kind = 'customer_tier'` y esté activa
   * (`CUST_PRICE_TIER_001`); jamás resuelve una tarifa de otra tienda.
   */
  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsInt({ message: 'La tarifa debe ser un identificador numérico' })
  @Type(() => Number)
  @Min(1, { message: 'La tarifa debe ser un identificador numérico' })
  price_tier_id?: number | null;

  // ===== Etiquetas CRM (crm_customer_tags) =====
  @ApiPropertyOptional({ type: BulkCustomerTagActionDto })
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => BulkCustomerTagActionDto)
  tag_action?: BulkCustomerTagActionDto;

  /**
   * QUI-1411 — activar o desactivar. Inactivo no puede entrar a la tienda en
   * línea; sus ventas y datos se conservan. Es reversible, a diferencia de
   * archivar (`DELETE /store/customers/:id`), que no va en masa.
   */
  @ApiPropertyOptional({ enum: ['active', 'inactive'] })
  @ValidateIf((_, value) => value !== undefined)
  @IsIn(['active', 'inactive'], { message: 'state debe ser active o inactive' })
  state?: 'active' | 'inactive';

  // ===== Ficha comercial (`store_users`) =====
  /** Canal por el que llegó. `null` = sin canal. */
  @ApiPropertyOptional({ enum: CRM_CUSTOMER_SOURCES, nullable: true })
  @IsOptional()
  @IsIn(CRM_CUSTOMER_SOURCES, { message: 'El canal no es válido' })
  source?: (typeof CRM_CUSTOMER_SOURCES)[number] | null;

  /** Responsable. `null` = sin asignar. Exige poder asignar en el CRM. */
  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsInt()
  @Min(1)
  owner_user_id?: number | null;

  /** Exige `store:crm_segments:manage`, como cargar clientes a un segmento. */
  @ApiPropertyOptional({ type: BulkCustomerSegmentActionDto })
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => BulkCustomerSegmentActionDto)
  segment_action?: BulkCustomerSegmentActionDto;

  @ApiPropertyOptional({ type: BulkCustomerConsentActionDto })
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => BulkCustomerConsentActionDto)
  consent_action?: BulkCustomerConsentActionDto;
}

/** Cuerpo de `POST /store/customers/bulk-edit` y de su `/preview`. */
export class BulkEditCustomersDto {
  @ApiProperty({ type: [Number] })
  @IsArray()
  @ArrayNotEmpty({ message: 'Selecciona al menos un cliente' })
  @ArrayMaxSize(
    MAX_BULK_EDIT_CUSTOMER_IDS,
    { message: `Puedes editar hasta ${MAX_BULK_EDIT_CUSTOMER_IDS} clientes por lote` },
  )
  @IsInt({ each: true })
  @Type(() => Number)
  ids: number[];

  @ApiProperty({ type: BulkEditableCustomerChangesDto })
  @IsObject()
  @ValidateNested()
  @Type(() => BulkEditableCustomerChangesDto)
  changes: BulkEditableCustomerChangesDto;
}

const MaxFilterValues = () =>
  ArrayMaxSize(MAX_BULK_CUSTOMER_FILTER_VALUES, {
    message: `Elige hasta ${MAX_BULK_CUSTOMER_FILTER_VALUES} valores en cada filtro`,
  });

/** Lista de textos en la query: `a=1&a=2` (o un solo valor). */
const TextList = () =>
  applyDecorators(
    Transform(({ obj, key }) => parseTextList(obj?.[key]), {
      toClassOnly: true,
    }),
    IsArray(),
    MaxFilterValues(),
  );

/** Lista de ids en la query: `1,2,3`. */
const IdList = () =>
  applyDecorators(
    Transform(({ value }) => parseIdList(value)),
    IsArray(),
    MaxFilterValues(),
    IsInt({ each: true }),
  );

const Match = () =>
  applyDecorators(
    IsOptional(),
    IsIn(FILTER_MATCHES, { message: 'Elige any (alguno) o all (todos)' }),
  );

/**
 * Filtros combinables del panel de selección masiva (QUI-1411).
 *
 * Todos son opcionales. Filtros distintos se suman (el cliente los cumple
 * todos); dentro de un filtro de varios valores basta con uno, salvo que su
 * `*_match` sea `all`. `search` usa el mismo criterio que el listado.
 *
 * El scope de tienda NO viaja aquí: lo impone el contexto autenticado
 * (`store_users.store_id`) y no es negociable desde la query.
 */
export class BulkCustomerFilterDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(120)
  search?: string;

  @ApiPropertyOptional({ enum: BULK_CUSTOMER_STATES, isArray: true })
  @IsOptional()
  @TextList()
  @IsIn(BULK_CUSTOMER_STATES, { each: true, message: 'Estado no válido' })
  state?: string[];

  @ApiPropertyOptional({ type: [Number] })
  @IsOptional()
  @IdList()
  tag_ids?: number[];

  @ApiPropertyOptional({ enum: FILTER_MATCHES })
  @Match()
  tag_match?: FilterMatch;

  @ApiPropertyOptional({ type: [Number] })
  @IsOptional()
  @IdList()
  segment_ids?: number[];

  @ApiPropertyOptional({ enum: FILTER_MATCHES })
  @Match()
  segment_match?: FilterMatch;

  /** Tarifas actuales; un cliente tiene una sola, así que basta con una. */
  @ApiPropertyOptional({ type: [Number] })
  @IsOptional()
  @IdList()
  price_tier_id?: number[];

  /** Clientes SIN tarifa; se suma a las tarifas elegidas. */
  @ApiPropertyOptional()
  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  without_price_tier?: boolean;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @TextList()
  @MaxLength(100, { each: true })
  city?: string[];

  /** Un cliente puede tener direcciones en varias ciudades. */
  @ApiPropertyOptional({ enum: FILTER_MATCHES })
  @Match()
  city_match?: FilterMatch;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @TextList()
  @MaxLength(100, { each: true })
  state_province?: string[];

  /** Alta desde (ISO 8601, inclusive). */
  @ApiPropertyOptional()
  @IsOptional()
  @IsISO8601({}, { message: 'created_from debe ser una fecha ISO 8601' })
  created_from?: string;

  /** Alta hasta (ISO 8601, inclusive). */
  @ApiPropertyOptional()
  @IsOptional()
  @IsISO8601({}, { message: 'created_to debe ser una fecha ISO 8601' })
  created_to?: string;

  @ApiPropertyOptional({ isArray: true })
  @IsOptional()
  @TextList()
  @IsIn([...Object.values(persona_type_enum), WITHOUT_FILTER_VALUE], {
    each: true,
    message: 'Tipo de persona no válido',
  })
  person_type?: string[];

  @ApiPropertyOptional({ isArray: true })
  @IsOptional()
  @TextList()
  @IsIn([...Object.values(tax_regime_enum), WITHOUT_FILTER_VALUE], {
    each: true,
    message: 'Régimen no válido',
  })
  tax_regime?: string[];

  @ApiPropertyOptional({ enum: DOCUMENT_TYPE_CODES, isArray: true })
  @IsOptional()
  @TextList()
  @IsIn(DOCUMENT_TYPE_CODES, {
    each: true,
    message: 'Tipo de documento no válido',
  })
  document_type?: string[];

  /** Canal por el que llegó (`store_users.crm_source`). */
  @ApiPropertyOptional({ isArray: true })
  @IsOptional()
  @TextList()
  @IsIn([...CRM_CUSTOMER_SOURCES, WITHOUT_FILTER_VALUE], {
    each: true,
    message: 'Canal no válido',
  })
  source?: string[];

  /** Le falta correo, teléfono o documento. */
  @ApiPropertyOptional({ enum: MISSING_CONTACT_FIELDS, isArray: true })
  @IsOptional()
  @TextList()
  @IsIn(MISSING_CONTACT_FIELDS, { each: true, message: 'Dato no válido' })
  missing?: string[];

  @ApiPropertyOptional({ enum: FILTER_MATCHES })
  @Match()
  missing_match?: FilterMatch;

  /** Última compra desde / hasta: la misma «Última compra» de su ficha. */
  @ApiPropertyOptional()
  @IsOptional()
  @IsISO8601({}, { message: 'last_purchase_from debe ser una fecha ISO 8601' })
  last_purchase_from?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsISO8601({}, { message: 'last_purchase_to debe ser una fecha ISO 8601' })
  last_purchase_to?: string;

  /** `true` = ha comprado alguna vez; `false` = nunca. */
  @ApiPropertyOptional()
  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  has_purchases?: boolean;

  /** Cuánto ha comprado: el mismo «Gasto total» de su ficha. */
  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  spent_min?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  spent_max?: number;

  /** Debe dinero en esta tienda. Exige poder ver las cuentas por cobrar. */
  @ApiPropertyOptional()
  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  has_debt?: boolean;

  /** Tiene saldo a favor (billetera o sobrante en línea). Exige poder ver las billeteras. */
  @ApiPropertyOptional()
  @IsOptional()
  @QueryBoolean()
  @IsBoolean()
  has_credit?: boolean;
}

/** Query del listado paginado del panel (filtros + paginación). */
export class BulkCustomerListQueryDto extends BulkCustomerFilterDto {
  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  /**
   * Ids concretos, para hidratar el stack de seleccionados cuando un
   * «seleccionar todos los del filtro» trajo ids que no están en la página
   * visible. No es un filtro del panel: es una lectura acotada por id.
   */
  @ApiPropertyOptional({ type: [Number] })
  @IsOptional()
  @Transform(({ value }) => parseIdList(value))
  @IsArray()
  @ArrayMaxSize(MAX_BULK_EDIT_CUSTOMER_IDS)
  @IsInt({ each: true })
  ids?: number[];
}

/**
 * Filtros ya resueltos: los de la query MÁS los `customer_ids` que el
 * controlador deriva de los segmentos (evaluación de reglas del CRM).
 *
 * `customer_ids` no está en el DTO a propósito: no es un parámetro público,
 * solo el resultado interno de compilar los segmentos pedidos.
 */
export type BulkCustomerFilters = BulkCustomerFilterDto & {
  customer_ids?: number[];
  ids?: number[];
};

/**
 * `1,2,3` (o `[1,2,3]`) → `[1,2,3]`. Los valores inválidos se descartan en vez
 * de romper el listado. No recorta: pasarse del tope lo rechaza el validador,
 * para que la pantalla no muestre como activo un valor que no se filtró.
 */
function parseIdList(value: unknown): number[] {
  const raw = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(',')
      : [];
  const ids = new Set<number>();
  for (const entry of raw) {
    const id = Number(String(entry).trim());
    // Fuera del rango `INT4`: Postgres reventaría el `IN` con un 500.
    if (!Number.isInteger(id) || id < 1 || id > 2_147_483_647) continue;
    ids.add(id);
  }
  return [...ids];
}

/** Textos sin repetir ni vacíos. No se parte por comas: «Bogotá, D.C.». */
function parseTextList(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  // Con muchos valores repetidos, el lector de la query arma un objeto.
  const list =
    typeof raw === 'object' ? Object.values(raw as object) : [raw];
  return [
    ...new Set(list.map((value) => String(value).trim()).filter(Boolean)),
  ];
}

/** Un campo que cambiaría de valor en una fila del preview. */
export class BulkCustomerFieldDiffDto {
  field: string;
  current: unknown;
  next: unknown;
}

/**
 * Resultado read-only por cliente.
 *
 * `warning` significa que el cambio SÍ se aplicará, pero con una consecuencia
 * que el operador debe conocer (sobrescribir una tarifa, vaciar nombre y
 * apellido, desactivar a quien debe o tiene saldo a favor…).
 */
export class BulkCustomerPreviewItemDto {
  id: number;
  name: string;
  document_number: string | null;
  status: BulkCustomerItemStatus;
  changes: BulkCustomerFieldDiffDto[];
  code?: string;
  message?: string;
}

export class BulkCustomerPreviewResultDto {
  total: number;
  ok: number;
  warnings: number;
  errors: number;
  /**
   * Cuántos clientes del lote tenían una tarifa DISTINTA y no nula que la
   * asignación va a sobrescribir. Es la cifra que el panel necesita para
   * confirmar en voz alta ("3 clientes tienen otra tarifa") antes de escribir.
   */
  tier_overwrite_count: number;
  /** QUI-1411 — se van a desactivar y deben dinero o tienen saldo a favor. */
  deactivate_with_balance_count: number;
  items: BulkCustomerPreviewItemDto[];
}

/** Resultado por cliente tras la aplicación real (no hay `warning` aquí). */
export class BulkCustomerResultItemDto {
  id: number;
  name: string;
  /**
   * `skipped`: el cliente ya tenía esos valores, así que no se escribió nada
   * (evita reportar como «editado» un no-op y reescribir `updated_at`).
   */
  status: 'ok' | 'skipped' | 'error';
  code?: string;
  message?: string;
}

export class BulkCustomerResultDto {
  total: number;
  successful: number;
  skipped: number;
  failed: number;
  results: BulkCustomerResultItemDto[];
}

/** Respuesta de `GET /store/customers/bulk-edit/ids`. */
export class BulkCustomerIdsDto {
  ids: number[];
  /** Total de clientes que cumplen el filtro, antes del tope. */
  total: number;
  /** `true` si el filtro devuelve más ids que el tope y la selección quedó corta. */
  capped: boolean;
}

/** Listas de la tienda para filtros y cambios, y qué puede usar la persona. */
export class BulkCustomerOptionsDto {
  cities: string[];
  state_provinces: string[];
  segments: { id: number; name: string; is_dynamic: boolean }[];
  tags: { id: number; name: string }[];
  /** Vacío si la persona no puede asignar responsables. */
  staff: { id: number; name: string }[];
  can_assign_owner: boolean;
  can_manage_segments: boolean;
  can_filter_debt: boolean;
  can_filter_credit: boolean;
}

/** Fila del listado del panel: lo justo para elegir y reconocer al cliente. */
export class BulkCustomerListRowDto {
  id: number;
  first_name: string;
  last_name: string;
  legal_name: string | null;
  document_type: string | null;
  document_number: string | null;
  email: string | null;
  phone: string | null;
  person_type: string | null;
  state: string;
  price_tier_id: number | null;
  price_tier_name: string | null;
  /** Ciudad/departamento de la dirección de facturación (o de envío si no hay). */
  city: string | null;
  state_province: string | null;
  created_at: Date | null;
}
