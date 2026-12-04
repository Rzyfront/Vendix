import {
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Min,
  MaxLength,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import {
  VAT_CALENDAR_CHANGE_DECISIONS,
  VatCalendarChangeDecision,
} from '@common/constants/fiscal-data-events';
import { ApiPropertyOptional, ApiSchema } from '@nestjs/swagger';

/**
 * «Sin valor» de un `<select>` es la cadena vacía, no `undefined`.
 *
 * Gemelo del de `UpdateStoreFiscalDataDto` a propósito: los tres carriles de
 * escritura de identidad fiscal —tienda, organización y plataforma
 * (`superadmin-fiscal-operations.controller.ts` reutiliza ESTE DTO)— comparten
 * el mismo `<app-legal-data-form>`, así que comparten el mismo blanco.
 *
 * `@IsOptional()` sólo se salta `undefined` y `null`; sin esto, un formulario
 * que envía la periodicidad en blanco recibía un 400 por un campo que el DTO
 * documenta como opcional con defecto.
 */
const blankToUndefined = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

/**
 * Person type for fiscal/tax purposes (Colombia).
 */
export enum OrgFiscalPersonType {
  NATURAL = 'NATURAL',
  JURIDICA = 'JURIDICA',
}

/**
 * Tax regime classification (Colombia DIAN).
 */
export enum OrgFiscalTaxRegime {
  COMUN = 'COMUN',
  SIMPLIFICADO = 'SIMPLIFICADO',
  GRAN_CONTRIBUYENTE = 'GRAN_CONTRIBUYENTE',
}

/**
 * Partial update payload for the `fiscal_data` section of
 * `organization_settings`.
 *
 * All fields are optional; the service performs a deep-merge over
 * `settings.fiscal_data` without touching other sections (branding, fonts,
 * inventory, payroll, panel_ui, fiscal_status).
 *
 * Canonical endpoint: `PATCH /organization/settings/fiscal-data`.
 */
@ApiSchema({ name: 'OrganizationUpdateFiscalDataDto' })
export class UpdateOrgFiscalDataDto {
  @ApiPropertyOptional({ example: 12 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  store_id?: number;

  @ApiPropertyOptional({ example: '900123456', maxLength: 32 })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  nit?: string;

  @ApiPropertyOptional({ example: '900123456', maxLength: 50 })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  tax_id?: string;

  @ApiPropertyOptional({ example: '7', maxLength: 2 })
  @IsOptional()
  @IsString()
  @MaxLength(2)
  nit_dv?: string;

  @ApiPropertyOptional({ example: '7', maxLength: 2 })
  @IsOptional()
  @IsString()
  @MaxLength(2)
  tax_id_dv?: string;

  @ApiPropertyOptional({
    enum: ['NIT', 'CC', 'CE', 'TI', 'PP', 'NIT_EXTRANJERIA'],
  })
  @IsOptional()
  @IsString()
  @IsIn(['NIT', 'CC', 'CE', 'TI', 'PP', 'NIT_EXTRANJERIA'])
  nit_type?: 'NIT' | 'CC' | 'CE' | 'TI' | 'PP' | 'NIT_EXTRANJERIA';

  @ApiPropertyOptional({ example: 'Comercializadora ABC S.A.S.', maxLength: 255 })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  legal_name?: string;

  @ApiPropertyOptional({ enum: OrgFiscalPersonType })
  @IsOptional()
  @IsEnum(OrgFiscalPersonType)
  person_type?: OrgFiscalPersonType;

  @ApiPropertyOptional({ enum: OrgFiscalTaxRegime })
  @IsOptional()
  @IsEnum(OrgFiscalTaxRegime)
  tax_regime?: OrgFiscalTaxRegime;

  @ApiPropertyOptional({ example: '4711', maxLength: 16 })
  @IsOptional()
  @IsString()
  @MaxLength(16)
  ciiu?: string;

  @ApiPropertyOptional({ example: 'Calle 100 # 15 - 20', maxLength: 255 })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  fiscal_address?: string;

  @ApiPropertyOptional({ example: 'CO', maxLength: 8 })
  @IsOptional()
  @IsString()
  @MaxLength(8)
  country?: string;

  @ApiPropertyOptional({ example: 'Cundinamarca', maxLength: 128 })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  department?: string;

  @ApiPropertyOptional({ example: 'Bogotá', maxLength: 128 })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  city?: string;

  @ApiPropertyOptional({ type: [String], example: ['O-13', 'O-15'] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @MaxLength(32, { each: true })
  tax_responsibilities?: string[];

  @ApiPropertyOptional({
    enum: ['bimonthly', 'four_monthly'],
    example: 'bimonthly',
    description:
      'Periodicidad de la declaración de IVA (art. 600 ET): bimestral o cuatrimestral; el IVA no es mensual. Solo aplica si el tenant es responsable de IVA (O-48). Sin ella, «Generar obligaciones» pide configurarla (FQ4).',
  })
  @IsOptional()
  @Transform(blankToUndefined)
  @IsString()
  @IsIn(['bimonthly', 'four_monthly'], {
    message:
      'La periodicidad del IVA es bimestral o cuatrimestral (art. 600 ET); el IVA no se declara mensualmente.',
  })
  vat_periodicity?: 'bimonthly' | 'four_monthly';

  @ApiPropertyOptional({
    enum: ['replace', 'keep'],
    description:
      'Solo al cambiar vat_periodicity: «replace» retira los recordatorios y obligaciones NO iniciadas de la periodicidad anterior; «keep» (o ausente) los conserva. No se persiste en fiscal_data.',
  })
  @IsOptional()
  @IsIn(VAT_CALENDAR_CHANGE_DECISIONS)
  vat_calendar_change?: VatCalendarChangeDecision;

  @ApiPropertyOptional({
    example: 'O-15',
    maxLength: 32,
    description:
      'Código DIAN del esquema tributario del emisor (TaxLevelCode): O-13, O-15, R-99-PN…',
  })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  tax_scheme?: string;

  @ApiPropertyOptional({
    example: false,
    description:
      'Whether this tenant acts as a withholding agent (retenedor) on purchases. Absent ⇒ false.',
  })
  @IsOptional()
  @IsBoolean()
  is_withholding_agent?: boolean;

  @ApiPropertyOptional({
    example: false,
    description:
      'Whether this tenant is a self-withholder (autorretenedor) and may be subject to being withheld. Absent ⇒ false.',
  })
  @IsOptional()
  @IsBoolean()
  is_self_withholder?: boolean;

  @ApiPropertyOptional({
    example: '11001',
    maxLength: 10,
    description:
      'Código DANE (Divipola) del municipio donde se ejerce la actividad. Cuando el target es una tienda (fiscal_scope=STORE), persiste en `stores.municipality_code`. No existe columna equivalente a nivel organización (el ICA se declara siempre por tienda).',
  })
  @IsOptional()
  @IsString()
  @MaxLength(10)
  municipality_code?: string;

  @ApiPropertyOptional({
    example: '4711',
    maxLength: 10,
    description:
      'Código CIIU de la actividad económica. Persiste en `stores.ciiu_code` (target tienda) o `organizations.ciiu_code` (target organización); usado en cascada store→org por el cálculo de ICA.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(10)
  ciiu_code?: string;
}
