import {
  IsString,
  IsBoolean,
  IsNumber,
  IsInt,
  Min,
  Max,
  IsEnum,
  IsArray,
  IsOptional,
  ValidateNested,
  IsUrl,
  IsUUID,
  Matches,
  IsIn,
  IsNotEmpty,
  MaxLength,
  ValidateIf,
  Equals,
  ArrayMinSize,
  ArrayMaxSize,
  Validate,
  ValidatorConstraint,
  ValidatorConstraintInterface,
  ValidationArguments,
} from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { StoreIndustry } from '../../stores/dto/index';
import {
  LAYOUT_MODES,
  LayoutMode,
  PRINT_FORMATS,
  PrintDocument,
  PrintDocumentConfig,
  PrintFormat,
  PrintingSettings,
} from '../interfaces/store-settings.interface';
import {} from './shipping-carriers.dto';

export class GeneralSettingsDto {
  // Campos de store_settings (existentes)
  @ApiProperty({ example: 'America/Bogota', required: false })
  @IsOptional()
  @IsString()
  timezone?: string;

  @ApiProperty({ example: 'USD', required: false })
  @IsOptional()
  @IsString()
  currency?: string;

  @ApiProperty({ example: 'es', required: false })
  @IsOptional()
  @IsString()
  language?: string;

  @ApiProperty({ example: false, required: false })
  @IsOptional()
  @IsBoolean()
  tax_included?: boolean;

  // Campos de la tabla stores (NUEVOS)
  @ApiProperty({ example: 'Mi Tienda', required: false })
  @IsOptional()
  @IsString()
  name?: string;

  // QUI-1003 — se escribe en `stores.slug` (no en el JSON de settings). El
  // formato y la unicidad por organización los valida el servicio, para
  // devolver STORE_SLUG_INVALID / STORE_SLUG_TAKEN con un mensaje claro.
  @ApiProperty({ example: 'tienda-central', required: false })
  @IsOptional()
  @IsString()
  slug?: string;

  // `null` es un valor de negocio, no ausencia: significa "borrá el logo".
  // `@IsOptional()` de class-validator salta la validación tanto para
  // `undefined` como para `null`, así que el borrado no rebota contra
  // `@IsString()` (QUI-289).
  @ApiProperty({ example: 'https://example.com/logo.png', required: false })
  @IsOptional()
  @IsString()
  logo_url?: string | null;

  @ApiProperty({
    enum: ['physical', 'online', 'hybrid', 'popup', 'kiosko'],
    example: 'physical',
    required: false,
  })
  @IsOptional()
  @IsIn(['physical', 'online', 'hybrid', 'popup', 'kiosko'])
  store_type?: 'physical' | 'online' | 'hybrid' | 'popup' | 'kiosko';

  @ApiProperty({
    enum: StoreIndustry,
    isArray: true,
    example: [StoreIndustry.RETAIL, StoreIndustry.RESTAURANT],
    required: false,
    description:
      'Multi-select industry classification. Mirrored to stores.industries; empty arrays are rejected.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @IsEnum(StoreIndustry, { each: true })
  industries?: StoreIndustry[];
}

export class InventorySettingsDto {
  @ApiProperty({ example: 10, required: false })
  @IsOptional()
  @IsNumber()
  @Min(0)
  low_stock_threshold?: number;

  @ApiProperty({
    enum: ['hide', 'show', 'disable', 'allow_backorder'],
    example: 'hide',
    required: false,
  })
  @IsOptional()
  @IsIn(['hide', 'show', 'disable', 'allow_backorder'])
  out_of_stock_action?: 'hide' | 'show' | 'disable' | 'allow_backorder';

  /**
   * SIN LECTOR — se acepta y se persiste, pero ningún servicio la consulta.
   * El descuento de inventario ocurre siempre; no hay forma de apagarlo por
   * configuración. Se conserva el campo para no romper a quien ya lo manda,
   * pero guardarlo no cambia nada. Ver `allow_negative_stock` abajo.
   */
  @ApiProperty({
    example: true,
    required: false,
    description:
      'INACTIVA: se persiste pero ningún proceso la lee. El inventario siempre se descuenta.',
  })
  @IsOptional()
  @IsBoolean()
  track_inventory?: boolean;

  /**
   * "Permitir sobreventa" (docs/plans/no-overselling-stock-guard-plan.md, step
   * 9). AHORA TIENE LECTOR: `StockValidatorService.resolveInventoryPolicy`.
   * Default `false`. ON → `assertLinesAvailable` no lanza (advierte),
   * `reserveStock` de los caminos de orden usa `allow_negative_available=true`,
   * y `commitOrderLines` usa `blockOnInsufficient=false` dejando on_hand /
   * available en NEGATIVO (sin recorte a 0). OFF (default) preserva el
   * comportamiento estricto previo (`POS_STOCK_INSUFFICIENT_001` / `INV_STOCK_001`
   * / `INV_STOCK_002`).
   */
  @ApiProperty({
    example: false,
    required: false,
    description:
      'Permitir sobreventa. Default false. ON: reservar/pagar/entregar/disparar a cocina no bloquean por falta de stock de PRODUCTOS y el disponible/on_hand puede quedar negativo.',
  })
  @IsOptional()
  @IsBoolean()
  allow_negative_stock?: boolean;

  /**
   * "Permitir sobre-uso de insumos" (docs/plans/no-overselling-stock-guard-plan.md,
   * step 9). Default `true` — ausente o `null` resuelve a `true` (nunca `?? false`).
   * Leído por `StockValidatorService.resolveInventoryPolicy`. ON → el chequeo de
   * insumos trackeados en fire/resend/producción advierte (`logger.warn` +
   * `stock_warnings`) en vez de bloquear, y consume completo dejando el insumo
   * NEGATIVO. OFF → bloquea con 409 `INV_STOCK_INSUFFICIENT_LINES` nombrando el
   * insumo faltante.
   */
  @ApiProperty({
    example: true,
    required: false,
    description:
      'Permitir sobre-uso de insumos. Default true (ausente/null = true). ON: fire/resend/producción no bloquean por insumo trackeado insuficiente; consumen completo dejando stock negativo.',
  })
  @IsOptional()
  @IsBoolean()
  allow_ingredient_overuse?: boolean;

  @ApiProperty({ enum: ['cpp', 'fifo'], example: 'cpp', required: false })
  @IsOptional()
  @IsIn(['cpp', 'fifo'])
  costing_method?: 'cpp' | 'fifo';

  @ApiProperty({
    enum: ['main_location', 'all_locations', 'register_location'],
    example: 'main_location',
    required: false,
    description:
      'Scope used by POS when locating stock for sale. `main_location` restricts POS to the store default location; `all_locations` allows any active location; `register_location` shows and sells only from the open cash register location.',
  })
  @IsOptional()
  @IsIn(['main_location', 'all_locations', 'register_location'])
  pos_stock_scope?: 'main_location' | 'all_locations' | 'register_location';

  @ApiProperty({
    enum: ['main_location', 'all_locations'],
    example: 'main_location',
    required: false,
    description:
      'Scope used by low-stock alerts. `main_location` evaluates only the default location; `all_locations` aggregates across all active locations.',
  })
  @IsOptional()
  @IsIn(['main_location', 'all_locations'])
  low_stock_alerts_scope?: 'main_location' | 'all_locations';

  /** QUI-1224 — «Diseño del punto de compra»: solo cambia la pantalla. */
  @ApiProperty({ enum: LAYOUT_MODES, example: 'table', required: false })
  @IsOptional()
  @IsIn(LAYOUT_MODES)
  purchase_layout_mode?: LayoutMode;
}

export class CheckoutSettingsDto {
  @ApiProperty({ example: true, required: false })
  @IsOptional()
  @IsBoolean()
  require_customer_data?: boolean;

  @ApiProperty({ example: false, required: false })
  @IsOptional()
  @IsBoolean()
  allow_guest_checkout?: boolean;

  @ApiProperty({ example: false, required: false })
  @IsOptional()
  @IsBoolean()
  allow_partial_payments?: boolean;

  @ApiProperty({ example: true, required: false })
  @IsOptional()
  @IsBoolean()
  require_payment_confirmation?: boolean;
}

export class NotificationsSettingsDto {
  @ApiProperty({ example: true, required: false })
  @IsOptional()
  @IsBoolean()
  email_enabled?: boolean;

  @ApiProperty({ example: false, required: false })
  @IsOptional()
  @IsBoolean()
  sms_enabled?: boolean;

  @ApiProperty({ example: true, required: false })
  @IsOptional()
  @IsBoolean()
  low_stock_alerts?: boolean;

  @ApiProperty({ example: true, required: false })
  @IsOptional()
  @IsBoolean()
  new_order_alerts?: boolean;

  @ApiProperty({ example: 'alerts@store.com', required: false })
  @IsOptional()
  @IsString()
  low_stock_alerts_email?: string;

  @ApiProperty({ example: 'orders@store.com', required: false })
  @IsOptional()
  @IsString()
  new_order_alerts_email?: string;

  @ApiProperty({ example: '+573001234567', required: false })
  @IsOptional()
  @IsString()
  @Matches(/^[\d+#*\s()-]*$/, {
    message:
      'El teléfono solo puede contener números y los símbolos + # * ( ) -',
  })
  low_stock_alerts_phone?: string;

  @ApiProperty({ example: '+573001234567', required: false })
  @IsOptional()
  @IsString()
  @Matches(/^[\d+#*\s()-]*$/, {
    message:
      'El teléfono solo puede contener números y los símbolos + # * ( ) -',
  })
  new_order_alerts_phone?: string;

  @ApiProperty({
    example: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
    required: false,
    nullable: true,
  })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsUUID()
  sound_id?: string | null;

  @ApiProperty({ example: 70, required: false, minimum: 0, maximum: 100 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  sound_volume?: number;

  @ApiProperty({ example: false, required: false })
  @IsOptional()
  @IsBoolean()
  sound_muted?: boolean;

  /**
   * Anticipación del aviso de vencimiento de cuotas de CxP, en días.
   * 0 desactiva el aviso anticipado; la vencida se sigue emitiendo.
   */
  @ApiProperty({ example: 1, required: false, minimum: 0, maximum: 30 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(30)
  ap_due_soon_days?: number;

  /**
   * Días antes del vencimiento de una membresía en que llega "Membresía por
   * vencer" (QUI-1196, default 3). Lo lee `MembershipExpiryNotifierJob` por
   * tienda; el rango es el del parámetro del aviso en el catálogo.
   */
  @ApiProperty({ example: 3, required: false, minimum: 1, maximum: 30 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(30)
  membership_expiring_days?: number;

  /**
   * Minutos antes del vencimiento de una tarea CRM en que se avisa "Tarea por
   * vencer" al responsable y a los apoyos (D2: 60).
   */
  @ApiProperty({ example: 60, required: false, minimum: 5, maximum: 1440 })
  @IsOptional()
  @IsInt()
  @Min(5)
  @Max(1440)
  task_due_soon_minutes?: number;

  /** Hora local de la tienda (0-23) del correo con las tareas que vencen ese día. */
  @ApiProperty({ example: 7, required: false, minimum: 0, maximum: 23 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(23)
  daily_digest_hour?: number;
}

export class ScaleDeviceConfigDto {
  @ApiProperty({ example: 9600, required: false })
  @IsOptional()
  @IsNumber()
  @IsIn([9600, 19200, 38400, 115200])
  baud_rate?: number;

  @ApiProperty({ example: 8, required: false, enum: [7, 8] })
  @IsOptional()
  @IsNumber()
  @IsIn([7, 8])
  data_bits?: 7 | 8;

  @ApiProperty({ example: 1, required: false, enum: [1, 2] })
  @IsOptional()
  @IsNumber()
  @IsIn([1, 2])
  stop_bits?: 1 | 2;

  @ApiProperty({
    example: 'none',
    required: false,
    enum: ['none', 'even', 'odd'],
  })
  @IsOptional()
  @IsIn(['none', 'even', 'odd'])
  parity?: 'none' | 'even' | 'odd';

  @ApiProperty({
    example: 'generic',
    required: false,
    enum: ['generic', 'cas', 'ohaus'],
  })
  @IsOptional()
  @IsIn(['generic', 'cas', 'ohaus'])
  protocol?: 'generic' | 'cas' | 'ohaus';
}

export class ScaleSettingsDto {
  @ApiProperty({ example: false, required: false })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiProperty({ example: true, required: false })
  @IsOptional()
  @IsBoolean()
  allow_manual_weight_entry?: boolean;

  @ApiProperty({ example: 'kg', required: false, enum: ['kg', 'g', 'lb'] })
  @IsOptional()
  @IsIn(['kg', 'g', 'lb'])
  default_weight_unit?: 'kg' | 'g' | 'lb';

  @ApiProperty({ type: ScaleDeviceConfigDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => ScaleDeviceConfigDto)
  device?: ScaleDeviceConfigDto;
}

export class CashRegisterSettingsDto {
  @ApiProperty({ example: false, required: false })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiProperty({ example: false, required: false })
  @IsOptional()
  @IsBoolean()
  require_session_for_sales?: boolean;

  @ApiProperty({ example: false, required: false })
  @IsOptional()
  @IsBoolean()
  allow_multiple_sessions_per_user?: boolean;

  @ApiProperty({ example: true, required: false })
  @IsOptional()
  @IsBoolean()
  auto_create_default_register?: boolean;

  @ApiProperty({ example: true, required: false })
  @IsOptional()
  @IsBoolean()
  require_closing_count?: boolean;

  @ApiProperty({ example: true, required: false })
  @IsOptional()
  @IsBoolean()
  track_non_cash_payments?: boolean;

  /**
   * QUI-1171 — «Cierre de caja ciego»: el cajero solo escribe el efectivo
   * contado; el detalle va a Cajas registradoras y al correo del dueño.
   */
  @ApiProperty({ example: false, required: false })
  @IsOptional()
  @IsBoolean()
  blind_close?: boolean;

  /**
   * QUI-1288 — «Incluir productos vendidos en el cierre»: el cierre impreso
   * agrega producto, cantidad neta y monto neto. Apagado por defecto.
   */
  @ApiProperty({ example: false, required: false })
  @IsOptional()
  @IsBoolean()
  include_products_in_close?: boolean;

  /**
   * QUI-1378 — listado corto de canceladas y devueltas en el cierre impreso y en
   * el correo. Apagado: solo los totales. Encendido por defecto.
   */
  @ApiProperty({ example: true, required: false })
  @IsOptional()
  @IsBoolean()
  reversals_detail_in_close?: boolean;
}

/**
 * Regla cruzada de propina sugerida: si el tipo es 'percentage' el valor no
 * puede pasar de 100. Constraint propio porque un `@ValidateIf` en la misma
 * propiedad saltaría TODOS sus demás validadores.
 */
@ValidatorConstraint({ name: 'tipSuggestedValueWithinType', async: false })
export class TipSuggestedValueWithinTypeConstraint
  implements ValidatorConstraintInterface
{
  validate(value: unknown, args: ValidationArguments): boolean {
    const dto = args.object as { suggested_type?: string };
    if (dto.suggested_type !== 'percentage') return true;
    if (typeof value !== 'number') return true;
    return value <= 100;
  }

  defaultMessage(): string {
    return 'suggested_value no puede ser mayor a 100 cuando suggested_type es percentage';
  }
}

export class TipsSettingsDto {
  @ApiProperty({ example: false, required: false })
  @IsOptional()
  @IsBoolean({ message: 'enabled debe ser verdadero o falso' })
  enabled?: boolean;

  @ApiProperty({ example: false, required: false })
  @IsOptional()
  @IsBoolean({ message: 'suggested_enabled debe ser verdadero o falso' })
  suggested_enabled?: boolean;

  @ApiProperty({ enum: ['percentage', 'fixed'], example: 'percentage', required: false })
  @IsOptional()
  @IsIn(['percentage', 'fixed'], {
    message: 'suggested_type debe ser percentage o fixed',
  })
  suggested_type?: 'percentage' | 'fixed';

  @ApiProperty({ example: 10, required: false })
  @IsOptional()
  @IsNumber(
    { maxDecimalPlaces: 2 },
    { message: 'suggested_value debe ser un número con máximo 2 decimales' },
  )
  @Min(0, { message: 'suggested_value no puede ser negativo' })
  @Validate(TipSuggestedValueWithinTypeConstraint)
  suggested_value?: number;
}

/** Cada prefijo debe medir exactamente `prefix_length` dígitos. */
@ValidatorConstraint({ name: 'prefixesMatchLength', async: false })
export class PrefixesMatchLengthConstraint
  implements ValidatorConstraintInterface
{
  validate(prefixes: unknown, args: ValidationArguments): boolean {
    if (!Array.isArray(prefixes)) return true;
    const len = (args.object as { prefix_length?: number }).prefix_length;
    if (typeof len !== 'number') return true;
    return prefixes.every((p) => typeof p === 'string' && p.length === len);
  }

  defaultMessage(): string {
    return 'Cada prefijo debe tener exactamente prefix_length dígitos';
  }
}

/**
 * Prefijo, código de producto y peso deben caber en los 12 primeros dígitos
 * (el 13.º es el dígito de control EAN-13), sin solaparse y con largo > 0
 * en código y peso. Se valida sobre `value_length` mirando todo el objeto.
 */
@ValidatorConstraint({ name: 'variableBarcodeLayout', async: false })
export class VariableBarcodeLayoutConstraint
  implements ValidatorConstraintInterface
{
  validate(_value: unknown, args: ValidationArguments): boolean {
    const f = args.object as Partial<
      Record<
        | 'prefix_length'
        | 'product_code_start'
        | 'product_code_length'
        | 'value_start'
        | 'value_length',
        number
      >
    >;
    const nums = [
      f.prefix_length,
      f.product_code_start,
      f.product_code_length,
      f.value_start,
      f.value_length,
    ];
    // Los tipos y rangos individuales los reportan sus propios validadores.
    if (!nums.every((n) => Number.isInteger(n))) return true;
    const DATA_DIGITS = 12;
    const spans: Array<[number, number]> = [
      [0, f.prefix_length!],
      [f.product_code_start!, f.product_code_start! + f.product_code_length!],
      [f.value_start!, f.value_start! + f.value_length!],
    ];
    if (f.product_code_length! < 1 || f.value_length! < 1) return false;
    if (spans.some(([, end]) => end > DATA_DIGITS)) return false;
    for (let i = 0; i < spans.length; i++) {
      for (let j = i + 1; j < spans.length; j++) {
        const [aStart, aEnd] = spans[i];
        const [bStart, bEnd] = spans[j];
        if (aStart < bEnd && bStart < aEnd) return false;
      }
    }
    return true;
  }

  defaultMessage(): string {
    return 'Prefijo, código de producto y peso deben caber en los primeros 12 dígitos sin solaparse';
  }
}

/**
 * Formato de etiqueta de balanza (código de barras de peso variable).
 * Ejemplo Rongta tipo 7: `DD IIIII WW.WWW C` (13 dígitos EAN-13).
 * Las posiciones son índices base 0 dentro del código de 13 dígitos.
 */
export class VariableBarcodeFormatDto {
  @ApiProperty({ example: 'fortaleza-rongta-07' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  id: string;

  @ApiProperty({ example: 'Balanza carnicería' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name: string;

  @ApiProperty({ example: true })
  @IsBoolean()
  enabled: boolean;

  @ApiProperty({
    enum: ['rongta_07', 'rongta_09', 'rongta_17', 'rongta_27', 'custom'],
  })
  @IsIn(['rongta_07', 'rongta_09', 'rongta_17', 'rongta_27', 'custom'])
  preset: 'rongta_07' | 'rongta_09' | 'rongta_17' | 'rongta_27' | 'custom';

  @ApiProperty({ example: 13 })
  @IsInt()
  @Equals(13)
  length: 13;

  @ApiProperty({
    example: ['21'],
    description: 'Prefijos numéricos de largo `prefix_length` (máx. 20)',
  })
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @Matches(/^\d{1,13}$/, {
    each: true,
    message: 'Cada prefijo debe ser numérico (máx. 13 dígitos)',
  })
  @Validate(PrefixesMatchLengthConstraint)
  prefixes: string[];

  @ApiProperty({ example: 2, minimum: 0, maximum: 13 })
  @IsInt()
  @Min(0)
  @Max(13)
  prefix_length: number;

  @ApiProperty({ example: 2, minimum: 0, maximum: 13 })
  @IsInt()
  @Min(0)
  @Max(13)
  product_code_start: number;

  @ApiProperty({ example: 5, minimum: 0, maximum: 13 })
  @IsInt()
  @Min(0)
  @Max(13)
  product_code_length: number;

  @ApiProperty({ example: 7, minimum: 0, maximum: 13 })
  @IsInt()
  @Min(0)
  @Max(13)
  value_start: number;

  @ApiProperty({ example: 5, minimum: 0, maximum: 13 })
  @IsInt()
  @Min(0)
  @Max(13)
  @Validate(VariableBarcodeLayoutConstraint)
  value_length: number;

  @ApiProperty({ example: 3, minimum: 0, maximum: 13 })
  @IsInt()
  @Min(0)
  @Max(13)
  value_decimals: number;

  @ApiProperty({ enum: ['kg', 'g'] })
  @IsIn(['kg', 'g'])
  value_unit: 'kg' | 'g';

  @ApiProperty({ example: 30, required: false })
  @IsOptional()
  @IsNumber()
  @Min(0)
  max_weight_kg?: number;
}

export class VariableBarcodesSettingsDto {
  @ApiProperty({ example: false, required: false })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiProperty({ type: () => [VariableBarcodeFormatDto], required: false })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => VariableBarcodeFormatDto)
  formats?: VariableBarcodeFormatDto[];
}

export class BarcodeScannerSettingsDto {
  @ApiProperty({ example: false, required: false })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiProperty({ type: () => VariableBarcodesSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => VariableBarcodesSettingsDto)
  variable_barcodes?: VariableBarcodesSettingsDto;
}

export class CustomerQueueSettingsDto {
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @IsNumber()
  queue_expiry_hours?: number;

  @IsOptional()
  @IsNumber()
  max_queue_size?: number;

  @IsOptional()
  @IsBoolean()
  require_email?: boolean;
}

export class PosSettingsDto {
  @ApiProperty({ example: false, required: false })
  @IsOptional()
  @IsBoolean()
  allow_anonymous_sales?: boolean;

  @ApiProperty({ example: false, required: false })
  @IsOptional()
  @IsBoolean()
  anonymous_sales_as_default?: boolean;

  /**
   * QUI-737 (B.4) — Alias de venta rápida (opt-in, default false).
   */
  @ApiProperty({ example: false, required: false })
  @IsOptional()
  @IsBoolean()
  allow_alias_sales?: boolean;

  /** @deprecated ADR-10: aceptar JSON histórico sin afectar el cobro. */
  @ApiProperty({ example: 'block', required: false, enum: ['block', 'warn', 'off'] })
  @IsOptional()
  @IsIn(['block', 'warn', 'off'], {
    message: 'tax_line_gate debe ser block, warn u off',
  })
  tax_line_gate?: 'block' | 'warn' | 'off';

  /**
   * QUI-737 (B.4) — Alias como default al abrir el POS. Dependencia DB-10 del
   * plan: solo tiene sentido si {@link allow_alias_sales} es true. Regla
   * cruzada: cuando `allow_alias_sales === false`, el campo debe ser `false`
   * (o estar ausente) — guardar `{allow:false, as_default:true}` se rechaza.
   *
   * El `@ValidateIf` gatea a `@IsOptional()+@Equals(false)`: ausente o `false`
   * pasan; `true` con alias desvinculado falla. El gemelo legacy
   * `anonymous_sales_as_default` NO tiene esta regla (deuda registrada).
   */
  @ValidateIf((o) => o.allow_alias_sales === false)
  @IsOptional()
  @Equals(false, {
    message:
      'alias_sales_as_default solo puede ser true cuando allow_alias_sales es true',
  })
  alias_sales_as_default?: boolean;

  /** QUI-1284 — «Registrar ventas con código de vendedor». */
  @ApiProperty({ example: false, required: false })
  @IsOptional()
  @IsBoolean()
  seller_code_enabled?: boolean;

  /**
   * QUI-1284 — «Exigir el código para registrar ventas». Con la principal
   * apagada no tiene efecto (`readSellerCodePolicy`).
   */
  @ApiProperty({ example: false, required: false })
  @IsOptional()
  @IsBoolean()
  seller_code_required?: boolean;

  @ApiProperty({
    example: {
      monday: { open: '09:00', close: '19:00' },
      tuesday: { open: '09:00', close: '19:00' },
    },
    type: Object,
    required: false,
  })
  @IsOptional()
  business_hours?: Record<string, { open: string; close: string }>;

  @ApiProperty({ example: false, required: false })
  @IsOptional()
  @IsBoolean()
  enable_schedule_validation?: boolean;

  @ApiProperty({ enum: ['continuous', 'custom'], example: 'continuous', required: false })
  @IsOptional()
  @IsIn(['continuous', 'custom'])
  schedule_mode?: 'continuous' | 'custom';

  @ApiProperty({ example: false, required: false })
  @IsOptional()
  @IsBoolean()
  offline_mode_enabled?: boolean;

  @ApiProperty({ example: true, required: false })
  @IsOptional()
  @IsBoolean()
  auto_print_receipt?: boolean;

  @ApiProperty({ example: true, required: false })
  @IsOptional()
  @IsBoolean()
  allow_price_edit?: boolean;

  @ApiProperty({ example: true, required: false })
  @IsOptional()
  @IsBoolean()
  allow_discount?: boolean;

  @ApiProperty({ example: 15, required: false })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  max_discount_percentage?: number;

  @ApiProperty({ example: false, required: false })
  @IsOptional()
  @IsBoolean()
  allow_refund_without_approval?: boolean;

  @ApiProperty({ type: ScaleSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => ScaleSettingsDto)
  scale?: ScaleSettingsDto;

  @ApiProperty({ type: () => CashRegisterSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => CashRegisterSettingsDto)
  cash_register?: CashRegisterSettingsDto;

  @ApiProperty({ type: () => TipsSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => TipsSettingsDto)
  tips?: TipsSettingsDto;

  @ApiProperty({ type: () => BarcodeScannerSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => BarcodeScannerSettingsDto)
  barcode_scanner?: BarcodeScannerSettingsDto;

  @ApiProperty({
    example: true,
    required: false,
    description: 'Show on-screen numeric keypad in POS cash payment',
  })
  @IsOptional()
  @IsBoolean()
  show_onscreen_keypad?: boolean;

  /** QUI-1224 — «Diseño del punto de venta»: solo cambia la pantalla. */
  @ApiProperty({ enum: LAYOUT_MODES, example: 'graphic', required: false })
  @IsOptional()
  @IsIn(LAYOUT_MODES)
  layout_mode?: LayoutMode;

  @ApiProperty({
    enum: ['contado', 'credito'],
    example: 'contado',
    required: false,
  })
  @IsOptional()
  @IsIn(['contado', 'credito'])
  default_payment_form?: 'contado' | 'credito';

  @ApiProperty({ type: () => CustomerQueueSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => CustomerQueueSettingsDto)
  customer_queue?: CustomerQueueSettingsDto;
}

/** Formato, margen y copias de UN documento imprimible. */
export class PrintDocumentConfigDto implements PrintDocumentConfig {
  @ApiProperty({ enum: PRINT_FORMATS, example: 'thermal_80' })
  @IsEnum(PRINT_FORMATS)
  format!: PrintFormat;

  @ApiProperty({
    example: 20,
    required: false,
    description:
      'Margen de página en milímetros. Se ignora en formatos de rollo, cuya página es `<ancho>mm auto` y no tiene margen del que hablar.',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(50)
  margin_mm?: number;

  // QUI-1199 (E-P15): el frontend lee y tipa este campo
  // (`document-print.service.ts` → `resolvePrintGeometry`) pero el DTO no lo
  // declaraba y el `ValidationPipe` (`forbidNonWhitelisted`) rechazaba guardar
  // las preferencias que lo incluían. Rango del cabezal de rollo: 58 mm → 42..54,
  // 80 mm → 64..76 (el kernel lo acota a [papel-16, papel-4]).
  @ApiProperty({
    example: 72,
    required: false,
    description:
      'Ancho imprimible del cabezal en mm (solo rollo). Si falta se usa el del papel (80 → 72, 58 → 48).',
  })
  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(42)
  @Max(76)
  printable_width_mm?: number;

  @ApiProperty({
    example: 1,
    required: false,
    description:
      'Copias impresas. 0 desactiva las impresiones automáticas; una impresión explícita siempre saca al menos una copia.',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(5)
  copies?: number;
}

/**
 * Configuración de impresión por tienda y por documento.
 *
 * Los doce documentos se declaran uno por uno en vez de aceptar un mapa libre
 * porque el `ValidationPipe` global corre con `whitelist: true` y
 * `forbidNonWhitelisted: true`: un mapa sin declarar se recorta o se rechaza, y
 * declararlo campo por campo es lo que hace que cada documento se valide de
 * verdad (formato dentro del enum, margen y copias en rango) en lugar de entrar
 * como JSON opaco.
 */
export class PrintingSettingsDto implements PrintingSettings {
  @ApiProperty({ type: () => PrintDocumentConfigDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => PrintDocumentConfigDto)
  pos_ticket?: PrintDocumentConfigDto;

  @ApiProperty({ type: () => PrintDocumentConfigDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => PrintDocumentConfigDto)
  invoice?: PrintDocumentConfigDto;

  @ApiProperty({ type: () => PrintDocumentConfigDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => PrintDocumentConfigDto)
  dispatch_ticket?: PrintDocumentConfigDto;

  @ApiProperty({ type: () => PrintDocumentConfigDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => PrintDocumentConfigDto)
  dispatch_note?: PrintDocumentConfigDto;

  @ApiProperty({ type: () => PrintDocumentConfigDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => PrintDocumentConfigDto)
  dispatch_route?: PrintDocumentConfigDto;

  @ApiProperty({ type: () => PrintDocumentConfigDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => PrintDocumentConfigDto)
  sales_order?: PrintDocumentConfigDto;

  @ApiProperty({ type: () => PrintDocumentConfigDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => PrintDocumentConfigDto)
  purchase_order?: PrintDocumentConfigDto;

  @ApiProperty({ type: () => PrintDocumentConfigDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => PrintDocumentConfigDto)
  quotation?: PrintDocumentConfigDto;

  @ApiProperty({ type: () => PrintDocumentConfigDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => PrintDocumentConfigDto)
  reservation?: PrintDocumentConfigDto;

  @ApiProperty({ type: () => PrintDocumentConfigDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => PrintDocumentConfigDto)
  layaway?: PrintDocumentConfigDto;

  @ApiProperty({ type: () => PrintDocumentConfigDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => PrintDocumentConfigDto)
  guest_order?: PrintDocumentConfigDto;

  @ApiProperty({ type: () => PrintDocumentConfigDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => PrintDocumentConfigDto)
  withholding_certificate?: PrintDocumentConfigDto;
}

/**
 * Red de seguridad en tiempo de compilación: `PrintingSettings` es un
 * `Partial<Record<...>>`, así que `implements` NO obliga a declarar todos los
 * documentos. Si alguien agrega uno a `PRINT_DOCUMENTS` y olvida declararlo
 * arriba, esta asignación falla nombrando al que falta — en vez de que el
 * documento nuevo se recorte en silencio en cada guardado, que es exactamente el
 * defecto que este DTO vino a cerrar.
 */
type PrintingDtoCoversEveryDocument =
  Exclude<PrintDocument, keyof PrintingSettingsDto> extends never
    ? true
    : [
        'Falta declarar este documento en PrintingSettingsDto:',
        Exclude<PrintDocument, keyof PrintingSettingsDto>,
      ];
const _printingDtoCoversEveryDocument: PrintingDtoCoversEveryDocument = true;
void _printingDtoCoversEveryDocument;

export class ReceiptsSettingsDto {
  @ApiProperty({ example: true, required: false })
  @IsOptional()
  @IsBoolean()
  print_receipt?: boolean;

  @ApiProperty({ example: false, required: false })
  @IsOptional()
  @IsBoolean()
  email_receipt?: boolean;

  @ApiProperty({ example: '', required: false })
  @IsOptional()
  @IsString()
  receipt_header?: string;

  @ApiProperty({ example: '¡Gracias por su compra!', required: false })
  @IsOptional()
  @IsString()
  receipt_footer?: string;

  // ── Electronic invoicing ──────────────────────────────────
  // Only meaningful once the store's `invoicing` fiscal area is active: an
  // habilitado merchant issues electronic invoices, not internal sale receipts.
  @ApiProperty({ example: 1, required: false, description: '0 = no imprimir' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(5)
  invoice_copies?: number;

  @ApiProperty({ example: false, required: false })
  @IsOptional()
  @IsBoolean()
  print_pos_ticket?: boolean;

  // ── Print formats ─────────────────────────────────────────
  @ApiProperty({
    example: 'letter',
    required: false,
    enum: PRINT_FORMATS,
    description: 'Formato de la representación gráfica de la factura',
  })
  @IsOptional()
  @IsEnum(PRINT_FORMATS)
  invoice_format?: PrintFormat;

  @ApiProperty({ example: 'thermal_80', required: false, enum: PRINT_FORMATS })
  @IsOptional()
  @IsEnum(PRINT_FORMATS)
  pos_ticket_format?: PrintFormat;

  @ApiProperty({ example: 1, required: false, description: '0 = no imprimir' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(5)
  pos_ticket_copies?: number;

  /**
   * Configuración por documento — la fuente de la verdad de los formatos.
   *
   * Vive bajo `receipts` y no como sección propia porque `KNOWN_SECTIONS`
   * descarta secciones desconocidas respondiendo 200.
   *
   * **Sin este DTO el bloque no persistía.** El `ValidationPipe` global corre con
   * `whitelist: true` (`main.ts`), así que una propiedad no declarada se recorta
   * antes de llegar al servicio: la pantalla guardaba, respondía 200 y sólo
   * surtían efecto los dos documentos que tienen espejo plano legacy
   * (`pos_ticket_format` / `invoice_format`). Los otros diez se descartaban en
   * silencio.
   */
  @ApiProperty({ type: () => PrintingSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => PrintingSettingsDto)
  printing?: PrintingSettingsDto;

  /**
   * ADR-7: Habilita la impresión del tiquete de despacho (dispatch_ticket).
   * Plano bajo `receipts` raíz para no ser dropeado por `KNOWN_SECTIONS`.
   */
  @ApiProperty({
    example: true,
    required: false,
    description:
      'Habilita la impresión del tiquete de despacho (dispatch_ticket). ' +
      'Si false, los 2 disparadores (POS auto + orden manual) NO imprimen.',
  })
  @IsOptional()
  @IsBoolean()
  print_dispatch_ticket_enabled?: boolean;

  /**
   * ADR-7: Si true y print_dispatch_ticket_enabled=true, el POS encadena auto
   * el tiquete de despacho junto con ticket POS/factura cuando la venta tiene
   * envío y `shipping_method !== 'direct_delivery'`. Default false (opt-in).
   */
  @ApiProperty({
    example: false,
    required: false,
    description:
      'Si true, el POS encadena auto el tiquete de despacho junto con el ' +
      'ticket POS o factura cuando la venta tiene envío y el método de envío ' +
      'no es direct_delivery. Default false (opt-in por admin).',
  })
  @IsOptional()
  @IsBoolean()
  print_dispatch_ticket_auto_with_pos?: boolean;

  /**
   * ADR-7: Si true y print_dispatch_ticket_enabled=true, al confirmar una
   * venta postventa se auto-imprime el tiquete de despacho (dispatch_ticket)
   * junto con el documento de venta. Default false (opt-in por admin).
   */
  @ApiProperty({
    example: false,
    required: false,
    description:
      'Si true, al confirmar una venta postventa se auto-imprime el tiquete ' +
      'de despacho junto con el documento de venta. Default false (opt-in ' +
      'por admin).',
  })
  @IsOptional()
  @IsBoolean()
  print_dispatch_ticket_auto_on_postventa?: boolean;

  /**
   * Decisión del usuario, 2026-08-31: habilita el tiquete de despacho
   * como tiquete de reclamo en ventas de MOSTRADOR (`direct_delivery`)
   * y PARA LLEVAR (`pickup`). Es una enmienda al ADR-6 — el guard
   * original «en mostrador no hay envío que despachar» sigue siendo
   * el camino por defecto; este interruptor lo reemplaza solo cuando
   * el admin lo activa explícitamente.
   *
   * `dine_in` (comensal come en el local, ya hay comanda de cocina)
   * y `other` (no definido) siguen en `false` aunque el interruptor
   * esté prendido — ese es el borde que no se puede invertir.
   *
   * Plano bajo `receipts` raíz (NO bajo `printing.dispatch_ticket`)
   * porque `KNOWN_SECTIONS` descarta secciones desconocidas
   * respondiendo 200 (`settings.service.ts:49`); si te equivocás de
   * nivel, el ajuste parece guardado y nunca persiste. ADR-7.
   */
  @ApiProperty({
    example: false,
    required: false,
    description:
      'Si true y print_dispatch_ticket_enabled=true, el tiquete de despacho ' +
      'se imprime también en ventas de mostrador (direct_delivery) y para ' +
      'llevar (pickup). El cliente paga en caja, espera a que le preparen ' +
      'la comida y reclama con el tiquete. Default false (opt-in por admin).',
  })
  @IsOptional()
  @IsBoolean()
  print_dispatch_ticket_on_counter?: boolean;
}

export class AppSettingsDto {
  @ApiProperty({
    example: 'Vendix',
    description: 'Nombre de la aplicación',
    required: false,
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  name?: string;

  @ApiProperty({
    example: '#7ED7A5',
    description: 'Color primario en formato HEX',
    required: false,
  })
  @IsOptional()
  @IsString()
  @Matches(/^#[0-9A-Fa-f]{6}$/, {
    message: 'primary_color must be a valid hex color (e.g., #7ED7A5)',
  })
  primary_color?: string;

  @ApiProperty({
    example: '#2F6F4E',
    description: 'Color secundario en formato HEX',
    required: false,
  })
  @IsOptional()
  @IsString()
  @Matches(/^#[0-9A-Fa-f]{6}$/, {
    message: 'secondary_color must be a valid hex color',
  })
  secondary_color?: string;

  @ApiProperty({
    example: '#FFFFFF',
    description: 'Color de acento en formato HEX',
    required: false,
  })
  @IsOptional()
  @IsString()
  @Matches(/^#[0-9A-Fa-f]{6}$/, {
    message: 'accent_color must be a valid hex color',
  })
  accent_color?: string;

  // Eje "estilo" del sistema de temas de dos ejes (modo × estilo). El modo
  // (light/dark/system) NO vive aquí: es preferencia de usuario, no branding de
  // tienda. 'glass' faltaba en el enum desde que se añadió el cuarto preset:
  // un PATCH de branding con theme='glass' respondía 400.
  @ApiProperty({
    enum: ['default', 'aura', 'glass', 'monocromo'],
    example: 'default',
    required: false,
  })
  @IsOptional()
  @ValidateIf((o) => o.theme !== undefined && o.theme !== null)
  @IsIn(['default', 'aura', 'glass', 'monocromo'], {
    message: 'theme must be one of "default", "aura", "glass", "monocromo"',
  })
  theme?: 'default' | 'aura' | 'glass' | 'monocromo';

  @ApiProperty({ example: 'https://example.com/logo.png', required: false })
  @IsOptional()
  @IsString()
  logo_url?: string | null;

  @ApiProperty({ example: 'https://example.com/favicon.ico', required: false })
  @IsOptional()
  @IsString()
  favicon_url?: string | null;
}

export class BrandingSettingsDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  name?: string;

  @IsOptional()
  @IsString()
  primary_color?: string;

  @IsOptional()
  @IsString()
  secondary_color?: string;

  @IsOptional()
  @IsString()
  accent_color?: string;

  @IsOptional()
  @IsString()
  background_color?: string;

  @IsOptional()
  @IsString()
  surface_color?: string;

  @IsOptional()
  @IsString()
  text_color?: string;

  @IsOptional()
  @IsString()
  text_secondary_color?: string;

  @IsOptional()
  @IsString()
  text_muted_color?: string;

  @IsOptional()
  @IsString()
  logo_url?: string | null;

  @IsOptional()
  @IsString()
  favicon_url?: string | null;

  @IsOptional()
  @IsString()
  custom_css?: string;
}

export class FontsSettingsDto {
  @IsOptional()
  @IsString()
  primary?: string;

  @IsOptional()
  @IsString()
  secondary?: string;

  @IsOptional()
  @IsString()
  headings?: string;
}

export class PublicationSettingsDto {
  @IsOptional()
  @IsBoolean()
  store_published?: boolean;

  @IsOptional()
  @IsBoolean()
  ecommerce_enabled?: boolean;

  @IsOptional()
  @IsBoolean()
  landing_enabled?: boolean;

  @IsOptional()
  @IsBoolean()
  maintenance_mode?: boolean;

  @IsOptional()
  @IsString()
  maintenance_message?: string;

  @IsOptional()
  @IsBoolean()
  allow_public_access?: boolean;
}

export class OperationsSettingsDto {
  @ApiProperty({ example: 15, required: false })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  default_preparation_time_minutes?: number;

  @ApiProperty({ example: 3, required: false, description: 'Hora (0-23) de cierre/reseteo diario del KDS' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(23)
  ticket_closing_hour?: number;
}

export class AvailabilitySettingsDto {
  /**
   * Days of the week (0=Sunday … 6=Saturday) on which the store wants
   * generic slot generation to produce slots. Mirrors
   * `AvailabilitySettings.working_days` in the store-settings interface.
   */
  @ApiProperty({
    type: [Number],
    example: [1, 2, 3, 4, 5],
    required: true,
    description:
      'Days of the week (0=Sun, 1=Mon, …, 6=Sat) the store is open. ' +
      'Used by AvailabilityService.generateGenericSlots as a fallback when ' +
      'no provider_schedules row covers the date. Default: Mon-Fri.',
  })
  @IsArray()
  @ArrayMinSize(1)
  @IsInt({ each: true })
  @Min(0, { each: true })
  @Max(6, { each: true })
  working_days: number[];
}

/** Default tariff of a carrier without one of their own (Vendix Repartos). */
export class CarrierDefaultTariffDto {
  @ApiProperty({ enum: ['per_stop', 'per_route'], example: 'per_stop' })
  @IsIn(['per_stop', 'per_route'])
  mode: 'per_stop' | 'per_route';

  @ApiProperty({ example: '1500.00', description: 'Decimal string, never a float' })
  @Matches(/^\d{1,10}(\.\d{1,2})?$/, {
    message: 'La tarifa del repartidor debe ser un valor de 0 en adelante',
  })
  amount: string;

  @ApiProperty({ example: 'COP', required: false })
  @IsOptional()
  @IsIn(['COP'])
  currency?: string;
}

export class CarrierSettingsDto {
  @ApiProperty({ type: CarrierDefaultTariffDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => CarrierDefaultTariffDto)
  default_tariff?: CarrierDefaultTariffDto;
}

export class DispatchSettingsDto {
  @ApiProperty({
    enum: ['live', 'on_close'],
    example: 'on_close',
    required: false,
    description:
      'When a COD order linked to a dispatch route reflects "delivered": `live` updates it on each stop settle; `on_close` only on route close (default).',
  })
  @IsOptional()
  @IsIn(['live', 'on_close'])
  order_state_update_mode?: 'live' | 'on_close';

  // Plan Despacho Economía — FASE 2 paso 9. Defaults globales de despacho.
  @ApiProperty({
    enum: ['prepaid', 'on_delivery'],
    required: false,
    description:
      'Fallback global: timing de pago del envío cuando el método no define política.',
  })
  @IsOptional()
  @IsIn(['prepaid', 'on_delivery'])
  default_payment_timing?: 'prepaid' | 'on_delivery';

  @ApiProperty({
    enum: ['none', 'per_delivery', 'per_route'],
    required: false,
    description: 'Fallback global: tipo de liquidación del transportista.',
  })
  @IsOptional()
  @IsIn(['none', 'per_delivery', 'per_route'])
  default_settlement_type?: 'none' | 'per_delivery' | 'per_route';

  @ApiProperty({
    enum: ['immediate_on_close'],
    required: false,
    description: 'Fallback global: cuándo se liquida el costo del transportista.',
  })
  @IsOptional()
  @IsIn(['immediate_on_close'])
  default_cost_settlement_timing?: 'immediate_on_close';

  @ApiProperty({
    required: false,
    description: 'ID de la ubicación origen por defecto para nuevas rutas.',
  })
  @IsOptional()
  @IsInt()
  default_origin_location_id?: number;

  @ApiProperty({
    required: false,
    description: 'Si true, una orden sin dirección de entrega no es despachable.',
  })
  @IsOptional()
  @IsBoolean()
  requires_dispatch_address?: boolean;

  @ApiProperty({
    required: false,
    description:
      'Permite "Crear remisión con ruta de despacho" en el selector de despacho (QUI-844). Default: true.',
  })
  @IsOptional()
  @IsBoolean()
  enable_dispatch_with_remision?: boolean;

  @ApiProperty({
    required: false,
    description:
      'Permite "Entrega completa" en el selector de despacho (QUI-844). Default: true.',
  })
  @IsOptional()
  @IsBoolean()
  enable_dispatch_direct_delivery?: boolean;

  @ApiProperty({
    required: false,
    description:
      'Permite "Enviar a despacho" (pool de repartidores) en el selector de despacho (QUI-844). Default: true.',
  })
  @IsOptional()
  @IsBoolean()
  enable_dispatch_to_pool?: boolean;

  @ApiProperty({
    required: false,
    nullable: true,
    description:
      'Entregar los platos al despachar. null = según el modo de cocina (física: sí; las demás: no).',
  })
  @IsOptional()
  @IsBoolean()
  deliver_dishes_on_dispatch?: boolean | null;

  @ApiProperty({
    enum: ['never', 'on_sale', 'on_dispatch', 'both'],
    required: false,
    nullable: true,
    description: 'Cuándo se imprime solo el tiquete de despacho. null = sin elegir.',
  })
  @IsOptional()
  @IsIn(['never', 'on_sale', 'on_dispatch', 'both'])
  ticket_print?: 'never' | 'on_sale' | 'on_dispatch' | 'both' | null;

  @ApiProperty({
    enum: ['ask', 'direct', 'with-note', 'to-dispatch'],
    required: false,
    nullable: true,
    description: 'Método predeterminado de «Despachar». null = preguntar siempre.',
  })
  @IsOptional()
  @IsIn(['ask', 'direct', 'with-note', 'to-dispatch'])
  default_method?: 'ask' | 'direct' | 'with-note' | 'to-dispatch' | null;
}

const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;

export class HospitalitySettingsDto {
  @ApiProperty({
    example: '15:00',
    required: false,
    description: 'Hotel check-in time (HH:mm, store time zone).',
  })
  @IsOptional()
  @Matches(HH_MM, { message: 'check_in_time debe tener formato HH:mm' })
  check_in_time?: string;

  @ApiProperty({
    example: '12:00',
    required: false,
    description: 'Hotel check-out time (HH:mm, store time zone).',
  })
  @IsOptional()
  @Matches(HH_MM, { message: 'check_out_time debe tener formato HH:mm' })
  check_out_time?: string;

  @ApiProperty({
    example: '06:00',
    required: false,
    description:
      'Time (HH:mm, store time zone) of the day after arrival when an unarrived confirmed reservation becomes no-show.',
  })
  @IsOptional()
  @Matches(HH_MM, { message: 'no_show_time debe tener formato HH:mm' })
  no_show_time?: string;

  @ApiProperty({
    example: '02:00',
    required: false,
    description:
      'Night audit time (HH:mm, store time zone): from then the nights before the current business day are charged to the in-house folios.',
  })
  @IsOptional()
  @Matches(HH_MM, { message: 'night_audit_time debe tener formato HH:mm' })
  night_audit_time?: string;

  @ApiProperty({
    example: '12345',
    required: false,
    description: 'Registro Nacional de Turismo (RNT) number of the hotel.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(20)
  rnt_number?: string;

  @ApiProperty({
    example: true,
    required: false,
    description:
      'H4.3 — notify the store every March to renew the RNT before March 31. Default true.',
  })
  @IsOptional()
  @IsBoolean()
  rnt_renewal_reminder?: boolean;

  @ApiProperty({
    example: true,
    required: false,
    description:
      'H4.1 — report each check-in and check-out to the MinCIT TRA. Informative only; off = nothing is recorded. Default true.',
  })
  @IsOptional()
  @IsBoolean()
  tra_enabled?: boolean;

  @ApiProperty({
    example: true,
    required: false,
    description:
      'H4.2 — list each entry and exit of a foreign guest for the SIRE (assisted). Informative only; off = nothing is recorded. Default true.',
  })
  @IsOptional()
  @IsBoolean()
  sire_enabled?: boolean;

  @ApiProperty({
    example: 24,
    required: false,
    description: 'H4.2 — hours after which a pending SIRE movement is shown in red (1-720). Default 24.',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(720)
  sire_overdue_hours?: number;

  @ApiProperty({
    example: 2.5,
    required: false,
    description:
      'H4.4 — Fontur contribution rate in per mil (‰) of the quarterly estimate (0-100). Default 2.5.',
  })
  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false, maxDecimalPlaces: 3 })
  @Min(0)
  @Max(100)
  fontur_rate_per_mil?: number;

  @ApiProperty({
    example: 0,
    required: false,
    description:
      'Overbooking allowance new room types start with (reservations above active rooms).',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(99)
  default_overbooking_allowance?: number;

  @ApiProperty({
    example: 'Restaurante',
    required: false,
    description: 'Folio origin shown for a POS sale or table bill charged to a room (H3.6).',
  })
  @IsOptional()
  @IsString()
  @MaxLength(60)
  room_charge_origin?: string;

  @ApiProperty({
    example: true,
    required: false,
    description:
      'H3.7 / D11 — the folio invoice requires a prior review by a user with store:lodging:folio:verify.',
  })
  @IsOptional()
  @IsBoolean()
  folio_invoice_verification?: boolean;

  @ApiProperty({
    example: 15,
    required: false,
    description:
      'H6.6 — minutes a web booking holds its rooms waiting for the online payment (5-120).',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(5)
  @Max(120)
  booking_hold_minutes?: number;

  @ApiProperty({
    example: 120,
    required: false,
    description:
      'QUI-1063c — minutes a guest gets to resend a transfer receipt the hotel rejected after the web hold expired (15-1440).',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(15)
  @Max(1440)
  payment_resubmit_minutes?: number;

  @ApiProperty({
    example: 15,
    required: false,
    description:
      'H6.2 — minutes between two automatic syncs of an imported iCal calendar (5-1440).',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(5)
  @Max(1440)
  ical_import_interval_minutes?: number;

  @ApiProperty({
    example: true,
    required: false,
    description: 'H8.2 — email the guest when a desk reservation is confirmed.',
  })
  @IsOptional()
  @IsBoolean()
  guest_email_confirmation?: boolean;

  @ApiProperty({
    example: true,
    required: false,
    description: 'H8.2 — email a reminder with the online check-in link before arrival.',
  })
  @IsOptional()
  @IsBoolean()
  guest_email_pre_arrival?: boolean;

  @ApiProperty({
    example: 48,
    required: false,
    description: 'H8.2 — hours before the check-in time the pre-arrival reminder goes out (12-168).',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(12)
  @Max(168)
  guest_email_pre_arrival_hours?: number;

  @ApiProperty({
    example: true,
    required: false,
    description: 'H8.2 — email a thank-you to the guest after check-out.',
  })
  @IsOptional()
  @IsBoolean()
  guest_email_post_stay?: boolean;

  @ApiProperty({
    example: true,
    required: false,
    description: 'H8.5 — the thank-you email asks the guest for a private rating of the stay.',
  })
  @IsOptional()
  @IsBoolean()
  guest_email_post_stay_review?: boolean;
}

/** QUI-1505 — «Qué se entrega desde cocina»: un interruptor por tipo de pedido. */
export class KdsDeliverableTypesDto {
  @ApiProperty({ example: false, required: false, description: 'Mesa. Default false.' })
  @IsOptional()
  @IsBoolean()
  table?: boolean;

  @ApiProperty({ example: true, required: false, description: 'Mostrador. Default true.' })
  @IsOptional()
  @IsBoolean()
  counter?: boolean;

  @ApiProperty({ example: true, required: false, description: 'Para llevar. Default true.' })
  @IsOptional()
  @IsBoolean()
  takeaway?: boolean;

  @ApiProperty({ example: true, required: false, description: 'Domicilio. Default true.' })
  @IsOptional()
  @IsBoolean()
  home_delivery?: boolean;

  @ApiProperty({
    example: true,
    required: false,
    description: 'Programados. Default true. A scheduled order also needs its own type on.',
  })
  @IsOptional()
  @IsBoolean()
  scheduled?: boolean;
}

/** QUI-1301 — impresión de comandas en cocina híbrida. */
export class HybridPrintingSettingsDto {
  @ApiProperty({
    enum: ['manual', 'on_fire', 'on_preparation'],
    example: 'manual',
    required: false,
    description:
      '`manual` (default): the kitchen ticket only prints with «Imprimir comanda». `on_fire`: it prints by itself when the order is sent to the kitchen, on the device that sent it. `on_preparation`: it prints by itself once per ticket when the KDS moves it from «En espera» to «En preparación», on that KDS.',
  })
  @IsOptional()
  @IsIn(['manual', 'on_fire', 'on_preparation'])
  print_trigger?: 'manual' | 'on_fire' | 'on_preparation';

  @ApiProperty({
    type: [Number],
    example: [],
    required: false,
    description:
      'KDS stations (kds.id) that only show tickets on screen and never print by themselves. Default [] (every station prints).',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @IsInt({ each: true })
  @Min(1, { each: true })
  screen_only_kds_ids?: number[];
}

/** QUI-1484 — orígenes de «Enviar a cocina al pedir». Ausente = incluido. */
export class KitchenAutoFireSourcesDto {
  @ApiProperty({ required: false, description: 'Caja.' })
  @IsOptional()
  @IsBoolean()
  counter?: boolean;

  @ApiProperty({ required: false, description: 'Tienda en línea, al quedar pagada o confirmada.' })
  @IsOptional()
  @IsBoolean()
  online?: boolean;

  @ApiProperty({ required: false, description: 'Domicilios y pedidos por chat.' })
  @IsOptional()
  @IsBoolean()
  delivery_chat?: boolean;

  @ApiProperty({ required: false, description: 'Pedidos programados, al empezar su franja.' })
  @IsOptional()
  @IsBoolean()
  scheduled?: boolean;

  @ApiProperty({ required: false, description: 'Vex y flujos.' })
  @IsOptional()
  @IsBoolean()
  vex?: boolean;
}

/** QUI-1484 — mesas y QR antes de encender la opción general. */
export class KitchenAutoFireBeforeDto {
  @ApiProperty({ required: false })
  @IsOptional()
  @IsBoolean()
  tables_auto_fire_on_add?: boolean;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsBoolean()
  qr_auto_fire?: boolean;
}

/** QUI-1484 — «Enviar a cocina al pedir». */
export class KitchenAutoFireSettingsDto {
  @ApiProperty({ required: false, example: false })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiProperty({ type: () => KitchenAutoFireSourcesDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => KitchenAutoFireSourcesDto)
  sources?: KitchenAutoFireSourcesDto;

  @ApiProperty({
    type: () => KitchenAutoFireBeforeDto,
    required: false,
    description: 'Mesas y QR como estaban antes de encender: apagar los devuelve.',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => KitchenAutoFireBeforeDto)
  before?: KitchenAutoFireBeforeDto;
}

export class RestaurantSettingsDto {
  @ApiProperty({
    example: false,
    required: false,
    description:
      'Enables paying/closing a table check directly from the table screen (table checkout).',
  })
  @IsOptional()
  @IsBoolean()
  enable_table_checkout?: boolean;

  @ApiProperty({
    enum: ['menu_only', 'mark_occupied', 'open_tab', 'require_staff'],
    example: 'menu_only',
    required: false,
    description:
      'Behavior when a customer scans a table QR code. `menu_only` (default) shows the digital menu without changing table state; `mark_occupied` marks the table occupied; `open_tab` also opens a tab (draft order); `require_staff` requires staff confirmation first.',
  })
  @IsOptional()
  @IsIn(['menu_only', 'mark_occupied', 'open_tab', 'require_staff'])
  qr_scan_behavior?: 'menu_only' | 'mark_occupied' | 'open_tab' | 'require_staff';

  @ApiProperty({
    example: false,
    required: false,
    description:
      'When true, scanning the QR auto-fires order items to KDS/kitchen (same as the POS "fire" action). Default false — items stay as a draft until staff fires them.',
  })
  @IsOptional()
  @IsBoolean()
  qr_auto_fire?: boolean;

  @ApiProperty({
    example: false,
    required: false,
    description:
      'When true, items added from the table session «Agregar a la cuenta» modal are fired to the KDS automatically.',
  })
  @IsOptional()
  @IsBoolean()
  tables_auto_fire_on_add?: boolean;

  @ApiProperty({
    enum: ['virtual', 'physical', 'hybrid'],
    example: 'virtual',
    required: false,
    description:
      'Kitchen mode. `virtual` (default) uses the KDS board; `physical` has no KDS screen: the ticket is printed on paper and dishes are marked delivered by hand; `hybrid` (QUI-1301) uses the KDS board like `virtual` and also prints the kitchen ticket according to `hybrid_printing`.',
  })
  @IsOptional()
  @IsIn(['virtual', 'physical', 'hybrid'])
  kitchen_mode?: 'virtual' | 'physical' | 'hybrid';

  @ApiProperty({
    type: () => HybridPrintingSettingsDto,
    required: false,
    description:
      'QUI-1301 — kitchen ticket printing in `hybrid` kitchen mode. Ignored in the other modes.',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => HybridPrintingSettingsDto)
  hybrid_printing?: HybridPrintingSettingsDto;

  @ApiProperty({
    type: () => KitchenAutoFireSettingsDto,
    required: false,
    description:
      'QUI-1484 — «Enviar a cocina al pedir». Default off. When on, orders of every included source go to the kitchen by themselves and the kitchen ticket prints where the printer is, never on the device that ordered.',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => KitchenAutoFireSettingsDto)
  kitchen_auto_fire?: KitchenAutoFireSettingsDto;

  @ApiProperty({
    example: false,
    required: false,
    description:
      'QUI-1272 — spoken KDS announcements. Default false. The voice is generated with the system AI model and spends the AI quota of the store plan.',
  })
  @IsOptional()
  @IsBoolean()
  kds_voice_enabled?: boolean;

  @ApiProperty({
    example: true,
    required: false,
    description:
      'QUI-1457 — «Pedir confirmación al cambiar el estado de un ticket». Default true. When false, «Iniciar» and «Listo» change the ticket with one tap.',
  })
  @IsOptional()
  @IsBoolean()
  kds_confirm_status_change?: boolean;

  @ApiProperty({
    type: () => KdsDeliverableTypesDto,
    required: false,
    description:
      'QUI-1505 — «Qué se entrega desde cocina». Which orders the KDS screen may mark as delivered. Interface only: permissions do not change and the server never rejects a delivery because of it. Merged key by key.',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => KdsDeliverableTypesDto)
  kds_deliverable_types?: KdsDeliverableTypesDto;

  @ApiProperty({
    enum: ['off', 'selected', 'all'],
    example: 'off',
    required: false,
    description:
      'QUI-1278 — send products that are not prepared (water, soda, beer) to the KDS as «Por entregar». `off` (default): nothing changes; `selected`: only products marked «Sí»; `all`: every physical product unless marked «No». Kitchens with a KDS screen (virtual and hybrid).',
  })
  @IsOptional()
  @IsIn(['off', 'selected', 'all'])
  kds_delivery_mode?: 'off' | 'selected' | 'all';

  @ApiProperty({
    enum: ['off', 'selected', 'all'],
    example: 'off',
    required: false,
    description:
      'QUI-1518 — list products that are not prepared on the paper kitchen ticket. `off` (default): nothing is listed; `selected`: only products marked «Sí»; `all`: every physical product unless marked «No». Physical and hybrid kitchens; independent of `kds_delivery_mode`.',
  })
  @IsOptional()
  @IsIn(['off', 'selected', 'all'])
  paper_delivery_mode?: 'off' | 'selected' | 'all';

  @ApiProperty({
    example: false,
    required: false,
    description:
      'QUI-1313 — «No permitir cerrar mesa sin pago». Default false. When true, closing a table session or freeing its table is rejected while its order has a balance to collect.',
  })
  @IsOptional()
  @IsBoolean()
  block_close_without_payment?: boolean;

  @ApiProperty({
    example: false,
    required: false,
    description:
      'QUI-1321 — «Buscar productos por categorías» en el modal de agregar productos de las mesas. Default false: el modal busca y lista productos como siempre. Cuando true, al abrir el modal (sin texto en el buscador) se ve la lista de categorías de la tienda; al tocar una categoría se listan sus productos y al agregar uno se sigue en los productos de esa categoría; la flecha atrás de la cabecera devuelve a la lista de categorías. Escribir en el buscador sigue buscando productos por texto.',
  })
  @IsOptional()
  @IsBoolean()
  table_search_by_categories?: boolean;

  @ApiProperty({
    example: false,
    required: false,
    description:
      'QUI-1458 — «Entregas automáticas». Default false: every line is delivered by hand. When true, lines that are not prepared are delivered when added, and kitchen/bar lines when their station marks them «Listo» (when sent, with a paper kitchen).',
  })
  @IsOptional()
  @IsBoolean()
  auto_delivery?: boolean;
}

export class FingerprintDeviceConfigDto {
  @ApiProperty({
    example: 'id_wrapper',
    required: false,
    enum: ['id_wrapper', 'template_sdk'],
    description:
      "Reader integration mode. `id_wrapper` (default, Tipo A): reader emits an opaque ID. `template_sdk` (Tipo B, plan only): reader ships a template to a configured SDK provider.",
  })
  @IsOptional()
  @IsIn(['id_wrapper', 'template_sdk'])
  reader_type?: 'id_wrapper' | 'template_sdk';

  @ApiProperty({
    example: 'zkteco',
    required: false,
    enum: ['zkteco', 'digitalpersona', 'generic_http'],
    description: 'SDK provider for `template_sdk` mode.',
  })
  @IsOptional()
  @IsIn(['zkteco', 'digitalpersona', 'generic_http'])
  sdk_provider?: 'zkteco' | 'digitalpersona' | 'generic_http';

  @ApiProperty({
    example: 'https://fingerprint-adapter.example.com/identify',
    required: false,
    description:
      'URL of the SDK adapter for `template_sdk` mode. Not used in `id_wrapper` mode.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  endpoint?: string;

  @ApiProperty({
    example: 'fp-sdk-prod',
    required: false,
    description:
      'Reference (NOT the key) to the API key used to authenticate against the SDK endpoint.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  api_key_ref?: string;

  @ApiProperty({
    example: 5000,
    required: false,
    description: 'Request timeout in milliseconds when calling the SDK.',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  timeout_ms?: number;

  @ApiProperty({
    example: 2000,
    required: false,
    description: 'Per-verification timeout in milliseconds (latency cap).',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  verify_timeout_ms?: number;
}

export class MembershipSettingsDto {
  @ApiProperty({
    example: false,
    required: false,
    description:
      'Enables ambient (background) access validation for gym memberships.',
  })
  @IsOptional()
  @IsBoolean()
  ambient_access_enabled?: boolean;

  @ApiProperty({
    example: false,
    required: false,
    description:
      'Kiosk mode: keeps the QR scanner always-on (continuous loop) on the Aforo tab for an unattended reception tablet.',
  })
  @IsOptional()
  @IsBoolean()
  qr_kiosk_mode?: boolean;

  @ApiProperty({
    example: 'fullscreen',
    required: false,
    enum: ['fullscreen', 'floating'],
    description:
      'Default display mode for the Aforo QR scanner: fullscreen overlay or a movable floating window (bubble).',
  })
  @IsOptional()
  @IsIn(['fullscreen', 'floating'])
  qr_scanner_default_mode?: 'fullscreen' | 'floating';

  @ApiProperty({
    example: false,
    required: false,
    description: 'Enables capacity (aforo) control for the membership area.',
  })
  @IsOptional()
  @IsBoolean()
  capacity_control_enabled?: boolean;

  @ApiProperty({
    example: 0,
    required: false,
    description: 'Maximum number of people allowed inside (aforo máximo).',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  max_capacity?: number;

  @ApiProperty({
    example: false,
    required: false,
    description:
      'When true, a turnstile controls entries/exits and automatic leveling is disabled.',
  })
  @IsOptional()
  @IsBoolean()
  turnstile_mode?: boolean;

  @ApiProperty({
    example: false,
    required: false,
    description:
      'Enables automatic capacity leveling (time-based decrement of the occupancy count).',
  })
  @IsOptional()
  @IsBoolean()
  auto_leveling_enabled?: boolean;

  @ApiProperty({
    example: 2,
    required: false,
    description:
      'Interval in hours after which automatic leveling decrements the occupancy count by 1 person.',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @IsIn([1, 2])
  auto_leveling_interval_hours?: number;

  @ApiProperty({
    type: FingerprintDeviceConfigDto,
    required: false,
    description:
      'Fingerprint reader device configuration. Default reader_type is `id_wrapper` (current behavior: reader emits an opaque ID, Vendix never sees the template).',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => FingerprintDeviceConfigDto)
  fingerprint_device?: FingerprintDeviceConfigDto;

  @ApiProperty({
    example: 'warn',
    required: false,
    enum: ['off', 'warn', 'block'],
    description:
      'Re-entry detection policy: off (disabled), warn (grant with a warning flag, no re-count), or block (deny with denied_re_entry). Default warn.',
  })
  @IsOptional()
  @IsIn(['off', 'warn', 'block'])
  re_entry_mode?: 'off' | 'warn' | 'block';

  @ApiProperty({
    example: 2,
    required: false,
    description:
      'Window in hours used by re_entry_mode to consider an access a re-entry. Default 2.',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  re_entry_window_hours?: number;
}

export class PanelUISettingsDto {
  @IsOptional()
  STORE_ADMIN?: Record<string, boolean>;

  @IsOptional()
  STORE_ECOMMERCE?: Record<string, boolean>;
}

export class AccountingFlowsSettingsDto {
  @IsOptional()
  @IsBoolean()
  invoicing?: boolean;

  @IsOptional()
  @IsBoolean()
  payments?: boolean;

  @IsOptional()
  @IsBoolean()
  expenses?: boolean;

  @IsOptional()
  @IsBoolean()
  payroll?: boolean;

  @IsOptional()
  @IsBoolean()
  credit_sales?: boolean;

  @IsOptional()
  @IsBoolean()
  inventory?: boolean;

  @IsOptional()
  @IsBoolean()
  returns?: boolean;

  @IsOptional()
  @IsBoolean()
  purchases?: boolean;

  @IsOptional()
  @IsBoolean()
  layaway?: boolean;

  @IsOptional()
  @IsBoolean()
  fixed_assets?: boolean;

  @IsOptional()
  @IsBoolean()
  withholding?: boolean;

  @IsOptional()
  @IsBoolean()
  settlements?: boolean;

  @IsOptional()
  @IsBoolean()
  wallet?: boolean;

  @IsOptional()
  @IsBoolean()
  cash_register?: boolean;

  @IsOptional()
  @IsBoolean()
  stock_transfers?: boolean;

  @IsOptional()
  @IsBoolean()
  commissions?: boolean;

  @IsOptional()
  @IsBoolean()
  ar_ap?: boolean;

  @IsOptional()
  @IsBoolean()
  installments?: boolean;
}

export class AccountingModuleFlowsDto {
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @IsBoolean()
  invoicing?: boolean;

  @IsOptional()
  @IsBoolean()
  payments?: boolean;

  @IsOptional()
  @IsBoolean()
  expenses?: boolean;

  @IsOptional()
  @IsBoolean()
  payroll?: boolean;

  @IsOptional()
  @IsBoolean()
  credit_sales?: boolean;

  @IsOptional()
  @IsBoolean()
  inventory?: boolean;

  @IsOptional()
  @IsBoolean()
  returns?: boolean;

  @IsOptional()
  @IsBoolean()
  purchases?: boolean;

  @IsOptional()
  @IsBoolean()
  layaway?: boolean;

  @IsOptional()
  @IsBoolean()
  fixed_assets?: boolean;

  @IsOptional()
  @IsBoolean()
  withholding?: boolean;

  @IsOptional()
  @IsBoolean()
  settlements?: boolean;

  @IsOptional()
  @IsBoolean()
  wallet?: boolean;

  @IsOptional()
  @IsBoolean()
  cash_register?: boolean;

  @IsOptional()
  @IsBoolean()
  stock_transfers?: boolean;

  @IsOptional()
  @IsBoolean()
  commissions?: boolean;

  @IsOptional()
  @IsBoolean()
  ar_ap?: boolean;

  @IsOptional()
  @IsBoolean()
  installments?: boolean;
}

export class PayrollModuleFlowsDto {
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;
}

export class InvoicingModuleFlowsDto {
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;
}

export class ModuleFlowsSettingsDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => AccountingModuleFlowsDto)
  accounting?: AccountingModuleFlowsDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => PayrollModuleFlowsDto)
  payroll?: PayrollModuleFlowsDto;

  @IsOptional()
  @ValidateNested()
  @Type(() => InvoicingModuleFlowsDto)
  invoicing?: InvoicingModuleFlowsDto;
}

/**
 * Services sub-form: where the technician performs the work.
 * Mirrors `store_settings.settings.services` on the backend.
 *
 * Captured in Configuración → General → Servicios. The ecommerce
 * booking flow reads `offer_home_service` to decide whether to
 * show the 'A domicilio' option, and `local_address` as the
 * technician's shop address for the 'En el local' option.
 */
export class ServicesAddressDto {
  @IsOptional() @IsString() address_line1?: string;
  @IsOptional() @IsString() address_line2?: string;
  @IsOptional() @IsString() city?: string;
  @IsOptional() @IsString() state_province?: string;
  @IsOptional() @IsString() country_code?: string;
  @IsOptional() @IsString() postal_code?: string;
}

export class ServicesSettingsDto {
  /**
   * Whether the technician goes to the customer's address. When
   * false, the ecommerce booking flow only shows the 'En el local'
   * option. Defaults to true.
   */
  @IsOptional() @IsBoolean() offer_home_service?: boolean;

  /** The technician's shop address (the 'En el local' option). */
  @IsOptional() @ValidateNested() @Type(() => ServicesAddressDto)
  local_address?: ServicesAddressDto;
}

/**
 * Reservations sub-form: how the booking/reschedule flows behave.
 * Mirrors `store_settings.settings.reservations` on the backend.
 *
 * Captured in Configuración → General → Reservas. Today only the
 * `allow_direct_reschedule` toggle is exposed — the rest of the
 * `reservations.*` keys (reminders, confirmation, check_in) are
 * consumed by background jobs and are not yet editable from the UI.
 */
export class ReservationsSettingsDto {
  /**
   * When true (default), customers reschedule a booking with a single
   * click and the change is applied immediately. When false, the
   * customer's reschedule becomes a PENDING REQUEST routed through
   * `booking_reschedule_requests` — the booking stays at its current
   * slot until an admin approves or rejects the request.
   *
   * Mirrors `ReservationsSettings.allow_direct_reschedule` in
   * `store-settings.interface.ts`.
   */
  @ApiProperty({
    example: true,
    required: false,
    description:
      'Si true, el cliente puede reprogramar su reserva al instante (1 click). ' +
      'Si false, la reprogramación queda como solicitud pendiente hasta que ' +
      'un admin apruebe o rechace.',
  })
  @IsOptional()
  @IsBoolean()
  allow_direct_reschedule?: boolean;

  /**
   * CP-POS-SVC-PERF-001 — store-level policy that gates whether the
   * POS can persist a `bookings` row on a draft order (Guardar) or
   * whether scheduling only becomes legal after payment (Cobrar).
   *
   *  - true (default): the POS POSTs /api/store/reservations right
   *    after Guardar so the cashier can book a slot before charging.
   *  - false: bookings are only persisted on the Cobrar path; the
   *    draft order survives without a booking until the cashier
   *    charges it. The editor atomic block attaches the booking then.
   */
  @ApiProperty({
    example: true,
    required: false,
    description:
      'Si true, el POS puede agendar un servicio al Guardar la orden. ' +
      'Si false, el agendamiento solo se persiste al Cobrar (pago confirmado).',
  })
  @IsOptional()
  @IsBoolean()
  allow_bookings_without_payment?: boolean;
}

/**
 * Régimen de IVA para contratos AIU (`operation_type = '09'`).
 *
 * Los dos regímenes existen en la ley y no hay uno correcto: cuál aplica lo
 * decide el CONTRATO. Por eso esto es configuración de la tienda y no una
 * constante del código.
 */
export class AiuSettingsDto {
  @ApiProperty({
    enum: ['et_462_1', 'decreto_1372_1992'],
    example: 'et_462_1',
    required: false,
    description:
      'Régimen de base gravable. `et_462_1` (default, E.T. art. 462-1 — aseo, vigilancia, servicios temporales): la base es el AIU COMPLETO, con piso del 10 % del contrato. `decreto_1372_1992` (art. 3 — contratos de construcción de inmueble): la base es ÚNICAMENTE la utilidad. El default es el conservador: declara más IVA, y pagar de más se recupera mientras que declarar de menos es sanción.',
  })
  @IsOptional()
  @IsIn(['et_462_1', 'decreto_1372_1992'])
  regime?: 'et_462_1' | 'decreto_1372_1992';

  @ApiProperty({
    example: 'servicio de aseo y cafetería para las sedes de Bogotá',
    required: false,
    description:
      'Objeto del contrato. Se concatena al literal obligatorio «Contrato de servicios AIU por concepto de: » en el `cbc:Note` de la línea de ADMINISTRACIÓN (Anexo Técnico 1.9, regla CAV03). La regla exige entre 20 y 5000 caracteres CONTANDO el prefijo, así que describe el contrato — un objeto vacío hace rechazar el documento.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(4900, {
    message:
      'contract_object no puede superar 4900 caracteres: la regla CAV03 limita el `cbc:Note` completo a 5000 y el prefijo obligatorio ya ocupa parte.',
  })
  contract_object?: string;

  @ApiProperty({
    example: true,
    required: false,
    description:
      'Aplica el piso legal del 10 % del valor del contrato sobre la base gravable (E.T. art. 462-1). Default true. Sólo tiene sentido bajo `et_462_1`. Cuando el AIU declarado queda por debajo del piso la emisión se RECHAZA indicando cuánto falta — no se infla la base en silencio, porque eso cambiaría el importe que el cliente firmó.',
  })
  @IsOptional()
  @IsBoolean()
  enforce_minimum_base?: boolean;

  @ApiProperty({
    example: 10,
    required: false,
    description:
      'Porcentaje del piso legal. Default 10. Configurable sólo por si la ley cambia; no es una palanca comercial.',
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  minimum_base_percent?: number;
}

/**
 * Parámetros de emisión fiscal que la ley deja al contribuyente.
 *
 * Va declarado acá **y** en `KNOWN_SECTIONS` (`settings.service.ts`). Las dos
 * cosas: el `ValidationPipe` corre con `whitelist: true`, así que sin la
 * propiedad en `UpdateSettingsDto` el `ValidationPipe` la borra; y el
 * sanitizador de `SettingsService` descarta toda clave de primer nivel que no
 * esté en `KNOWN_SECTIONS` **respondiendo 200 igual**. Faltando cualquiera de
 * las dos, el PATCH del usuario se pierde sin que nadie se entere.
 */
/**
 * Comportamiento fiscal del carril del POS.
 *
 * Es el ÚNICO parámetro que distingue las dos superficies sobre el mismo motor:
 * qué se hace al cerrar una venta de mostrador. Las reglas de validación y el
 * documento que se emite son idénticos en ambas.
 */
export class PosInvoicingSettingsDto {
  @ApiProperty({
    example: true,
    required: false,
    description:
      'Emite el documento electrónico automáticamente al cerrar una venta en el POS. Default true: si la tienda está habilitada ante la DIAN, cada venta debe soportarse con un documento, y esperar a que el cajero lo pida a mano es como se acumulan ventas sin soporte. La emisión ocurre SIEMPRE fuera del cobro, así que apagarlo no acelera la caja — sólo obliga a pedir el documento a mano desde el POS.',
  })
  @IsOptional()
  @IsBoolean()
  auto_emit?: boolean;

  @ApiProperty({
    enum: ['queue', 'ignore'],
    example: 'queue',
    required: false,
    description:
      'Qué se hace con una venta de mostrador que quedó sin documento fiscal. `queue` (default): el fallo se anota en la cola de reintentos con su motivo, y desde ahí es visible en el indicador del POS, en el listado de facturas y reintentable. `ignore`: el fallo sólo queda en el log — para la tienda que emite a mano y no quiere borradores a medio capturar en la cola. NINGUNO de los dos bloquea la venta: cuando esta política se lee, el cobro ya está confirmado en base de datos.',
  })
  @IsOptional()
  @IsIn(['queue', 'ignore'])
  on_failure?: 'queue' | 'ignore';
}

/**
 * Comportamiento fiscal del carril de e-commerce (tienda en línea).
 *
 * Sin esta declaración el `ValidationPipe` con `whitelist:true` borraría la
 * clave del PATCH en silencio, respondiendo 200. La contraparte del merge por
 * sub-clave vive en `settings.service.ts` (el loop `['aiu','pos','ecommerce']`);
 * faltando cualquiera de las dos, la preferencia no se persiste.
 */
export class EcommerceInvoicingSettingsDto {
  @ApiProperty({
    example: true,
    required: false,
    description:
      'Emite el documento electrónico automáticamente al cerrar una venta en la tienda en línea. Default true: hoy este carril emite SIEMPRE sin bandera, así que apagarlo sin cambiar el default afectaría a todas las tiendas de golpe.',
  })
  @IsOptional()
  @IsBoolean()
  auto_emit?: boolean;
}

/** QUI-1382 — documentos soporte creados a mano por la tienda. */
export class SupportDocumentInvoicingSettingsDto {
  @ApiProperty({
    example: false,
    required: false,
    description:
      'Envía a la DIAN el documento soporte al crearlo. Default false: se guarda como borrador y se envía a mano.',
  })
  @IsOptional()
  @IsBoolean()
  auto_emit?: boolean;
}

export class InvoicingSettingsDto {
  @ApiProperty({ type: AiuSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => AiuSettingsDto)
  aiu?: AiuSettingsDto;

  @ApiProperty({ type: PosInvoicingSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => PosInvoicingSettingsDto)
  pos?: PosInvoicingSettingsDto;

  @ApiProperty({ type: EcommerceInvoicingSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => EcommerceInvoicingSettingsDto)
  ecommerce?: EcommerceInvoicingSettingsDto;

  @ApiProperty({ type: SupportDocumentInvoicingSettingsDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => SupportDocumentInvoicingSettingsDto)
  support_document?: SupportDocumentInvoicingSettingsDto;
}

/**
 * Vexi público (F2): the customer-facing chat on the store's public apps
 * (ecommerce, product page, service page). Off by default; only an explicit
 * `true` publishes it. Independent from `vexi.enabled`.
 */
export class VexiPublicSettingsDto {
  @ApiProperty({
    example: false,
    required: false,
    description:
      'Publica a Vexi en las apps públicas de la tienda. Con false no hay burbuja y los endpoints públicos de Vexi responden deshabilitado.',
  })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;
}

/**
 * Master switch for the Vexi assistant.
 *
 * Defaults to disabled: Vexi writes into the commerce's own data, so each store
 * turns it on deliberately instead of inheriting it. Only an explicit `true`
 * enables it.
 *
 * The switch is enforced in three places, not one — route guard, sidebar entry, and
 * the Vexi endpoints themselves — because one that only hides the UI is bypassed by
 * calling the API by hand.
 */
export class VexiSettingsDto {
  @ApiProperty({
    example: true,
    required: false,
    description:
      'Habilita el asistente Vexi para toda la tienda. Con false el dock no se monta y los endpoints de Vexi responden módulo deshabilitado.',
  })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  /**
   * @deprecated T16/N5 — la tienda ya no configura el motor de voz (lo define
   * superadmin y la voz es solo por API). Se sigue aceptando UNA versión para que
   * una pestaña abierta con el selector viejo no reciba un 400 al guardar, pero
   * `SettingsService.updateSettings` lo descarta: nunca se persiste.
   */
  @ApiProperty({
    example: 'pipeline',
    enum: ['realtime', 'pipeline'],
    required: false,
    deprecated: true,
    description:
      'OBSOLETO: se acepta y se ignora. El motor de voz ya no es configurable por tienda.',
  })
  @IsOptional()
  @IsIn(['realtime', 'pipeline'])
  voice_engine?: 'realtime' | 'pipeline';
}

export class PromotionsSettingsDto {
  @ApiProperty({
    example: 'winner_takes_all',
    enum: ['winner_takes_all', 'stacking_groups'],
    required: false,
    description:
      'Estrategia de evaluacion de promociones. `winner_takes_all` (default): 1 sola promocion por orden. `stacking_groups`: promociones disjuntas por producto/categoria se aplican concurrentemente.',
  })
  @IsOptional()
  @IsIn(['winner_takes_all', 'stacking_groups'])
  evaluation_strategy?: 'winner_takes_all' | 'stacking_groups';

  @ApiProperty({
    example: 50,
    required: false,
    description:
      'Tope maximo porcentual de descuento acumulado permitido sobre la orden (1-90).',
  })
  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(90)
  max_combined_discount_percentage?: number;

  @ApiProperty({
    example: true,
    required: false,
    description:
      'Permite que promociones de orden (scope=order) se apliquen sobre el residual tras descuentos por item.',
  })
  @IsOptional()
  @IsBoolean()
  allow_order_promo_stacking?: boolean;

  @ApiProperty({
    example: false,
    required: false,
    description:
      'Excluye lineas con tarifa mayorista de recibir promociones automaticas adicionales.',
  })
  @IsOptional()
  @IsBoolean()
  exclude_tier_priced_lines?: boolean;

  @ApiProperty({
    example: true,
    required: false,
    description:
      'Activa componentes visuales de alta conversion (escalas interactivas, barra de incentivo gamificada) en storefront y POS.',
  })
  @IsOptional()
  @IsBoolean()
  enable_high_conversion_ui?: boolean;
}

// Reutiliza `HH_MM` declarado arriba en este archivo.
export class ScheduledOrdersWeeklyBlockDto {
  @ApiProperty({ example: 2, description: '0 = domingo … 6 = sábado' })
  @IsInt()
  @Min(0)
  @Max(6)
  day_of_week: number;

  @ApiProperty({ example: '08:00' })
  @Matches(HH_MM, { message: 'La hora debe tener el formato HH:mm.' })
  start_time: string;

  @ApiProperty({ example: '18:00' })
  @Matches(HH_MM, { message: 'La hora debe tener el formato HH:mm.' })
  end_time: string;
}

export class ScheduledOrderReminderRuleDto {
  @ApiProperty({ example: 1440, description: 'Minutos antes del inicio de la franja' })
  @IsInt()
  @Min(5)
  @Max(10080)
  minutes_before: number;

  @ApiProperty({ example: true })
  @IsBoolean()
  enabled: boolean;

  @ApiProperty({ example: true })
  @IsBoolean()
  notify_staff: boolean;

  @ApiProperty({ example: false })
  @IsBoolean()
  notify_customer: boolean;
}

/** QUI-1015 — what happens with the advance payment when a scheduled order is cancelled. */
export class ScheduledOrderCancellationPolicyDto {
  @ApiProperty({ enum: ['refund_all', 'retain_percent', 'retain_fixed', 'retain_all'], example: 'refund_all' })
  @IsIn(['refund_all', 'retain_percent', 'retain_fixed', 'retain_all'], {
    message: 'El modo de la política de cancelación no es válido',
  })
  mode: 'refund_all' | 'retain_percent' | 'retain_fixed' | 'retain_all';

  @ApiProperty({ example: 30, required: false, nullable: true })
  @ValidateIf((o) => o.mode === 'retain_percent' || (o.percent !== null && o.percent !== undefined))
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'Indica el porcentaje a retener (hasta 2 decimales)' })
  @Min(0, { message: 'El porcentaje a retener debe estar entre 0 y 100' })
  @Max(100, { message: 'El porcentaje a retener debe estar entre 0 y 100' })
  percent: number | null;

  @ApiProperty({ example: 50000, required: false, nullable: true })
  @ValidateIf((o) => o.mode === 'retain_fixed' || (o.fixed_amount !== null && o.fixed_amount !== undefined))
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'Indica el valor fijo a retener (hasta 2 decimales)' })
  @Min(0, { message: 'El valor fijo a retener no puede ser negativo' })
  fixed_amount: number | null;

  @ApiProperty({ example: null, required: false, nullable: true })
  @ValidateIf((o) => o.tax_category_id !== null && o.tax_category_id !== undefined)
  @IsInt({ message: 'El impuesto de los gastos de reserva no es válido' })
  @Min(1, { message: 'El impuesto de los gastos de reserva no es válido' })
  tax_category_id: number | null;

  @ApiProperty({ enum: ['original_payment', 'store_credit'], required: false })
  @IsOptional()
  @IsIn(['original_payment', 'store_credit'], {
    message: 'El destino de lo que no se retiene no es válido',
  })
  refund_destination?: 'original_payment' | 'store_credit';

  @ApiProperty({ example: 24, required: false, nullable: true })
  @ValidateIf((o) => o.retain_within_hours !== null && o.retain_within_hours !== undefined)
  @IsInt({ message: 'Las horas de anticipación deben ser un número entero' })
  @Min(1, { message: 'Las horas de anticipación deben estar entre 1 y 720' })
  @Max(720, { message: 'Las horas de anticipación deben estar entre 1 y 720' })
  retain_within_hours?: number | null;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsBoolean()
  show_on_ticket?: boolean;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsBoolean()
  show_online?: boolean;

  @ApiProperty({ required: false, nullable: true })
  @ValidateIf((o) => o.customer_notice !== null && o.customer_notice !== undefined)
  @IsString()
  @MaxLength(500, { message: 'El texto de la política admite hasta 500 caracteres' })
  customer_notice?: string | null;
}

/** Espejo de `store_settings.settings.scheduled_orders`. Se edita como un todo. */
export class ScheduledOrdersSettingsDto {
  @ApiProperty({ example: false, required: false })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiProperty({ type: [ScheduledOrdersWeeklyBlockDto], required: false })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ScheduledOrdersWeeklyBlockDto)
  weekly_schedule?: ScheduledOrdersWeeklyBlockDto[];

  @ApiProperty({ example: 120, required: false })
  @IsOptional()
  @IsInt()
  @Min(15)
  @Max(1440)
  slot_duration_minutes?: number;

  @ApiProperty({ example: 3, required: false })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  slot_capacity?: number;

  @ApiProperty({ example: 15, required: false, nullable: true })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10000)
  day_capacity?: number | null;

  @ApiProperty({ example: 24, required: false })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(720)
  min_lead_time_hours?: number;

  @ApiProperty({ example: 30, required: false })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  max_days_ahead?: number;

  // Obsoleto e ignorado: la entrega usa los métodos de envío de la tienda.
  // Se sigue aceptando porque `forbidNonWhitelisted` rechazaría el guardado de
  // un cliente en caché que aún lo envía.
  @ApiProperty({ example: ['pickup'], required: false, deprecated: true })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @IsIn(['pickup', 'delivery'], { each: true })
  fulfillment_types?: Array<'pickup' | 'delivery'>;

  @ApiProperty({ type: [ScheduledOrderReminderRuleDto], required: false })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ScheduledOrderReminderRuleDto)
  reminders?: ScheduledOrderReminderRuleDto[];

  @ApiProperty({ type: ScheduledOrderCancellationPolicyDto, required: false })
  @IsOptional()
  @ValidateNested()
  @Type(() => ScheduledOrderCancellationPolicyDto)
  cancellation_policy?: ScheduledOrderCancellationPolicyDto;
}

/** Regla de recordatorio de cuota a crédito: N días antes del vencimiento. */
export class CreditReminderRuleDto {
  @ApiProperty({ example: 3, description: 'Días antes del vencimiento (0 = el mismo día)' })
  @IsInt()
  @Min(0)
  @Max(30)
  days_before: number;

  @ApiProperty({ example: true })
  @IsBoolean()
  enabled: boolean;

  @ApiProperty({ example: true })
  @IsBoolean()
  notify_staff: boolean;

  @ApiProperty({ example: true })
  @IsBoolean()
  notify_customer: boolean;
}

/** Espejo de `store_settings.settings.credit_reminders`. Se edita como un todo. */
export class CreditRemindersSettingsDto {
  @ApiProperty({ example: false, required: false })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiProperty({ type: [CreditReminderRuleDto], required: false })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => CreditReminderRuleDto)
  reminders?: CreditReminderRuleDto[];
}

/** Espejo de `store_settings.settings.crm` (Bandeja de clientes, QUI-1198). */
export class CrmSettingsDto {
  @ApiProperty({
    example: false,
    required: false,
    description:
      'Las respuestas de tus clientes a los correos de la tienda llegan a la Bandeja en lugar de tu correo. Apagado por defecto.',
  })
  @IsOptional()
  @IsBoolean()
  email_replies_to_inbox?: boolean;
}

/** Espejo de `store_settings.settings.bank_reconciliation` (QUI-1330). */
export class BankReconciliationSettingsDto {
  @ApiProperty({
    example: true,
    required: false,
    description: 'Conciliación bancaria nueva. Encendida por defecto.',
  })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiProperty({
    example: true,
    required: false,
    description:
      'Quien tenga permiso puede reabrir una conciliación cerrada. En falso, nadie reabre.',
  })
  @IsOptional()
  @IsBoolean()
  allow_reopen?: boolean;
}

/** Espejo de `store_settings.settings.transfer_verification` (QUI-1488). */
export class TransferVerificationSettingsDto {
  @ApiProperty({
    enum: ['close', 'wait'],
    required: false,
    description: 'Cerrar la venta y verificar después (por defecto) o esperar la confirmación.',
  })
  @IsOptional()
  @IsIn(['close', 'wait'])
  on_charge?: 'close' | 'wait';

  @ApiProperty({ example: 10, required: false, description: 'Minutos sin aviso del banco para alertar.' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(720)
  alert_minutes?: number;
}

/** Espejo de `store_settings.settings.reported_payments` (QUI-1519). */
export class ReportedPaymentsSettingsDto {
  @ApiProperty({ example: false, required: false, description: 'Los meseros pueden avisar pagos. No da permiso de cobro.' })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiProperty({ example: ['waiter'], required: false, description: 'Roles que pueden avisar pagos.' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(100, { each: true })
  roles?: string[];
}

/** Espejo de `store_settings.settings.payment_voice` (QUI-1465). */
export class PaymentVoiceSettingsDto {
  @ApiProperty({
    example: false,
    required: false,
    description: 'La caja anuncia los pagos en voz alta. Apagado por defecto.',
  })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiProperty({
    enum: ['amount', 'bank', 'table', 'customer'],
    required: false,
    description: 'Qué dice: solo el valor, más el banco, más la mesa, más el cliente.',
  })
  @IsOptional()
  @IsIn(['amount', 'bank', 'table', 'customer'])
  detail?: 'amount' | 'bank' | 'table' | 'customer';

  @ApiProperty({ example: true, required: false, description: 'Anuncia los pagos confirmados.' })
  @IsOptional()
  @IsBoolean()
  announce_confirmed?: boolean;

  @ApiProperty({ example: true, required: false, description: 'Anuncia las transferencias por verificar.' })
  @IsOptional()
  @IsBoolean()
  announce_unverified?: boolean;

  @ApiProperty({ example: true, required: false, description: 'Avisa cuando un pago está repetido.' })
  @IsOptional()
  @IsBoolean()
  announce_repeated?: boolean;

  @ApiProperty({ example: true, required: false, description: 'Avisa cuando un pago no coincide.' })
  @IsOptional()
  @IsBoolean()
  announce_review?: boolean;
}

/** Espejo de `store_settings.settings.product_options`. */
export class ProductOptionsSettingsDto {
  @ApiProperty({ example: false, required: false })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiProperty({
    example: true,
    required: false,
    description:
      'QUI-1005 — Permitir adiciones en la tienda en línea. Default true. En false la tienda en línea no muestra adiciones y el checkout público las rechaza (OPT_ONLINE_DISABLED); el POS no cambia.',
  })
  @IsOptional()
  @IsBoolean()
  allow_online?: boolean;
}
