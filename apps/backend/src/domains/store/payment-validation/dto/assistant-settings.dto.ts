import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsInt,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  ValidateIf,
} from 'class-validator';

/**
 * Cambios a la configuración del asistente (todos opcionales). Los rangos los
 * valida el servicio con `ASSISTANT_LIMITS` (400 PAYVAL_SETTINGS_INVALID); aquí
 * solo se valida el tipo.
 */
export class UpdateAssistantSettingsDto {
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @IsBoolean()
  notices_email_enabled?: boolean;

  /** En `auto` es obligatoria: se enciende sola al activarlo y no se puede apagar (QUI-1522). */
  @IsOptional()
  @IsBoolean()
  ai_enabled?: boolean;

  /** Finalizar la orden sola cuando se valide su pago (QUI-1489). No depende del asistente. */
  @IsOptional()
  @IsBoolean()
  auto_finish_orders?: boolean;

  /** Pasar a `auto` exige `acknowledge_auto_risk`, `disclaimer_version`, el asistente encendido (QUI-1449) y un plan que la incluya (QUI-1522). */
  @IsOptional()
  @IsIn(['indicator', 'auto'])
  mode?: 'indicator' | 'auto';

  /** La persona aceptó el riesgo de la validación automática (en pruebas): al activarla, subir el tope o bajar el umbral. */
  @IsOptional()
  @IsBoolean()
  acknowledge_auto_risk?: boolean;

  /** Versión del aviso de responsabilidad que la persona leyó y aceptó al activar `auto` (QUI-1464). */
  @IsOptional()
  @IsInt()
  disclaimer_version?: number;

  @IsOptional()
  @IsInt()
  window_before_minutes?: number;

  @IsOptional()
  @IsInt()
  window_after_minutes?: number;

  @IsOptional()
  @IsInt()
  pos_window_minutes?: number;

  @IsOptional()
  @IsNumber()
  amount_tolerance_abs?: number;

  @IsOptional()
  @IsNumber()
  amount_tolerance_pct?: number;

  @IsOptional()
  @IsInt()
  auto_threshold?: number;

  @IsOptional()
  @IsNumber()
  auto_max_amount?: number;

  /** Correo desde el que se reenvían los avisos; `null` lo quita. */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsEmail()
  authorized_forwarder_email?: string | null;

  /** Nombre fácil del correo que se está conectando: «Correo de la empresa» (QUI-1467). */
  @IsOptional()
  @IsString()
  @MaxLength(80)
  source_name?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsInt({ each: true })
  destination_bank_account_ids?: number[];
}
