import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsEnum,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  CUSTOMER_FORM_CONSENT_SOURCES,
  type CustomerFormConsentSource,
} from '../consent/customer-consent';
import { Transform } from 'class-transformer';
import {
  identification_type_enum,
  persona_type_enum,
  tax_regime_enum,
} from '@prisma/client';
import { DOCUMENT_TYPE_CODES } from '../../../../common/constants/document-types';
import { DocumentNumberMatchesType } from '../../../../common/validators/document-number.validator';
import { JuridicaNameRule } from '../../../../common/validators/juridica-name.validator';
import {
  IsWhatsappUsername,
  normalizeWhatsappUsernameInput,
} from '../../../../common/utils/whatsapp-username.util';
import { NitDvMatches } from '../../../../common/validators/nit-dv.validator';
import { FiscalResponsibilityInCatalogRule } from '../../../../common/validators/fiscal-responsibility.validator';

// Local aliases so the DTO and consumers can read property types in PascalCase
// while keeping the snake_case Prisma export names at the boundary.
type IdentificationType =
  (typeof identification_type_enum)[keyof typeof identification_type_enum];
type PersonaType =
  (typeof persona_type_enum)[keyof typeof persona_type_enum];
type TaxRegime = (typeof tax_regime_enum)[keyof typeof tax_regime_enum];

export class CreateCustomerDto {
  @ApiPropertyOptional({
    example: 'juan.perez@example.com',
    description:
      'Correo del cliente. Opcional: sin correo el cliente se crea igual (solo el nombre es necesario).',
  })
  @Transform(({ value }) =>
    typeof value === 'string' && value.trim() === '' ? undefined : value,
  )
  @IsOptional()
  @IsEmail({}, { message: 'Ingresa un correo válido' })
  email?: string | null;

  @ApiPropertyOptional({
    example: 'Juan',
    description:
      "Nombre. Requerido cuando `person_type === 'NATURAL'`; debe ser NULL/vacío para personas jurídicas (la razón social ocupa ese rol).",
  })
  @IsOptional()
  @IsString()
  first_name?: string | null;

  @ApiPropertyOptional({
    example: 'Perez',
    description:
      "Apellido. Requerido cuando `person_type === 'NATURAL'`; debe ser NULL/vacío para personas jurídicas.",
  })
  @IsOptional()
  @IsString()
  last_name?: string | null;

  @ApiPropertyOptional({
    example: 'Acme S.A.S',
    description:
      "Razón social. Requerida cuando `person_type === 'JURIDICA'`; debe ser NULL/vacía para personas naturales.",
  })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  legal_name?: string | null;

  @ApiPropertyOptional({ example: '12345678' })
  @IsOptional()
  @IsString()
  @DocumentNumberMatchesType()
  document_number?: string | null;

  @ApiPropertyOptional({ example: 'CC', enum: DOCUMENT_TYPE_CODES })
  @IsOptional()
  @IsEnum(identification_type_enum, {
    message: 'document_type debe ser uno de los códigos DIAN válidos',
  })
  document_type?: IdentificationType | null;

  @ApiPropertyOptional({
    example: '7',
    description:
      'Dígito de verificación del NIT (módulo 11). Solo aplica cuando document_type=NIT. Validado contra computeNitDv(document_number).',
  })
  @IsOptional()
  @IsString()
  @MaxLength(1)
  @Matches(/^\d?$/, {
    message:
      'verification_digit debe ser un único dígito (0-9) o estar vacío',
  })
  @NitDvMatches()
  verification_digit?: string | null;

  @ApiPropertyOptional({ example: '3001234567' })
  @IsString()
  @IsOptional()
  @Matches(/^[\d+#*\s()-]*$/, {
    message:
      'El teléfono solo puede contener números y los símbolos + # * ( ) -',
  })
  phone?: string | null;

  @ApiPropertyOptional({
    example: 'juan.perez',
    description:
      'QUI-1257 · Usuario de WhatsApp, con o sin «@». Único por tienda; `null` o vacío lo quita. Permite registrar al cliente sin teléfono.',
  })
  @Transform(normalizeWhatsappUsernameInput)
  @IsOptional()
  @IsWhatsappUsername()
  whatsapp_username?: string | null;

  @ApiPropertyOptional({
    description: 'Tax regime (fiscal classification)',
    enum: tax_regime_enum,
  })
  // El modal de clientes precarga este control con `customer.tax_regime ?? ''`
  // y siempre reenvía el formulario completo: un cliente sin régimen guardado
  // vuelve como '' en cada PATCH, y `@IsEnum` la rechaza con 400 aunque nadie
  // haya tocado el campo. `''` no es un valor DIAN válido, así que se
  // normaliza a `null` (igual que `verification_digit`/`ciiu_code`) antes de
  // validar.
  @Transform(({ value }) =>
    typeof value === 'string' && value.trim() === '' ? null : value,
  )
  @IsOptional()
  @IsEnum(tax_regime_enum, {
    message: 'tax_regime debe ser uno de los regímenes tributarios válidos',
  })
  tax_regime?: TaxRegime | null;

  @ApiPropertyOptional({
    description: 'Person type for withholding resolution',
    enum: persona_type_enum,
  })
  // Mismo problema que `tax_regime`: el modal reenvía '' cuando el cliente no
  // tiene tipo de persona clasificado. `@IsOptional()` ignora los validadores
  // de esta propiedad (incluido `@JuridicaNameRule`) cuando el valor es
  // `null`/`undefined`, y la regla jurídica ya es un no-op cuando
  // `person_type !== 'JURIDICA'`, así que normalizar a `null` es seguro.
  @Transform(({ value }) =>
    typeof value === 'string' && value.trim() === '' ? null : value,
  )
  @IsOptional()
  @IsEnum(persona_type_enum, {
    message: "person_type debe ser 'NATURAL' o 'JURIDICA'",
  })
  @JuridicaNameRule()
  person_type?: PersonaType | null;

  @ApiPropertyOptional({
    description:
      'Lista de responsabilidades fiscales del RUT (DIAN). Cada código debe pertenecer al catálogo canónico FISCAL_RESPONSIBILITIES.',
    example: ['O-13', 'O-15'],
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @FiscalResponsibilityInCatalogRule()
  fiscal_responsibilities?: string[];

  @ApiPropertyOptional({
    description:
      'Código CIIU de actividad económica (4 dígitos, RUT rev. 4 AC). La descripción oficial se resuelve client-side.',
    example: '4711',
  })
  @IsOptional()
  @IsString()
  @MaxLength(10)
  @Matches(/^\d{2,4}$/, {
    message: 'ciiu_code debe ser un código numérico de 2 a 4 dígitos',
  })
  ciiu_code?: string | null;

  @ApiPropertyOptional({
    description:
      'Whether the customer is a withholding agent (agente de retención)',
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  is_withholding_agent?: boolean;

  @ApiPropertyOptional({
    description:
      'Tarifa preferencial del cliente en esta tienda (solo tarifas de cliente). `null` la quita.',
    nullable: true,
  })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsInt()
  @Min(1)
  price_tier_id?: number | null;

  @ApiPropertyOptional({
    description:
      'QUI-1217 · «Permiso para comunicarnos contigo» (WhatsApp, SMS y correo). Ausente = sin cambio.',
  })
  @IsOptional()
  @IsBoolean()
  contact_consent?: boolean;

  @ApiPropertyOptional({
    description:
      'QUI-1217 · «Publicidad inteligente a tu medida». Ausente = sin cambio.',
  })
  @IsOptional()
  @IsBoolean()
  smart_ads_consent?: boolean;

  @ApiPropertyOptional({
    description: 'QUI-1217 · Dónde se capturó el permiso (historial).',
    enum: CUSTOMER_FORM_CONSENT_SOURCES,
  })
  @IsOptional()
  @IsIn(CUSTOMER_FORM_CONSENT_SOURCES)
  consent_source?: CustomerFormConsentSource;
}
