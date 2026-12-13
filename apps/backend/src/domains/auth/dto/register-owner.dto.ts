import {
  IsEmail,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  IsIn,
  MaxLength,
  ValidateNested,
  IsBoolean,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsStrongPassword } from '../../../common/validators/password-policy';

export const INTENDED_PLAN_CYCLES = [
  'monthly',
  'quarterly',
  'semiannual',
  'annual',
  'lifetime',
] as const;
export const INTENDED_PLAN_SOURCES = ['pricing', 'trial'] as const;

/** Plan the visitor picked on the landing/pricing page (plan code or id). */
export class IntendedPlanDto {
  @ApiProperty({ example: 'emprendedor', description: 'Plan code or id' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  plan: string;

  @ApiPropertyOptional({ enum: INTENDED_PLAN_CYCLES })
  @IsOptional()
  @IsIn(INTENDED_PLAN_CYCLES as unknown as string[])
  billing_cycle?: (typeof INTENDED_PLAN_CYCLES)[number];

  @ApiPropertyOptional({ enum: INTENDED_PLAN_SOURCES })
  @IsOptional()
  @IsIn(INTENDED_PLAN_SOURCES as unknown as string[])
  source?: (typeof INTENDED_PLAN_SOURCES)[number];
}

/**
 * OPS-37: what the browser saw on the first commercial page of the visit.
 * Raw data only; the channel is derived server-side (utils/signup-attribution).
 */
export class SignupAttributionDto {
  @ApiPropertyOptional({ example: 'google' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  utm_source?: string;

  @ApiPropertyOptional({ example: 'cpc' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  utm_medium?: string;

  @ApiPropertyOptional({ example: 'pos-colombia' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  utm_campaign?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(100)
  utm_term?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(100)
  utm_content?: string;

  @ApiPropertyOptional({ description: 'The landing URL carried a gclid (value not sent)' })
  @IsOptional()
  @IsBoolean()
  has_gclid?: boolean;

  @ApiPropertyOptional({ example: 'google.com', description: 'Referrer host only' })
  @IsOptional()
  @IsString()
  @MaxLength(253)
  referrer_host?: string;

  @ApiPropertyOptional({ example: '/sectores/restaurantes', description: 'Path only, no query' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  landing_path?: string;

  @ApiPropertyOptional({ example: '2026-12-08T20:00:00.000Z' })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  captured_at?: string;
}

export class RegisterOwnerDto {
  @ApiProperty({
    example: 'Mi Super Tienda',
    description: 'Nombre de la nueva organización',
  })
  @IsString()
  @IsNotEmpty({ message: 'El nombre de la organización es requerido' })
  @Transform(({ value }) =>
    typeof value === 'string'
      ? value.trim().replace(/[^a-zA-Z0-9áéíóúÁÉÍÓÚñÑ\s.,'&@()-]/g, '')
      : value,
  )
  organization_name: string;

  @ApiProperty({
    example: 'usuario@email.com',
    description: 'Correo electrónico del usuario',
  })
  @IsEmail({}, { message: 'Debe ser un email válido' })
  @IsNotEmpty({ message: 'El email es requerido' })
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  email: string;

  @ApiProperty({
    example: 'Password@123',
    description:
      'Contraseña del usuario (mínimo 8 caracteres, al menos un carácter especial)',
  })
  @IsString({ message: 'La contraseña debe ser un string' })
  @IsNotEmpty({ message: 'La contraseña es requerida' })
  @IsStrongPassword()
  password: string;

  @ApiProperty({ example: 'Juan', description: 'Nombre del usuario' })
  @IsString({ message: 'El nombre debe ser un string' })
  @IsNotEmpty({ message: 'El nombre es requerido' })
  first_name: string;

  @ApiProperty({ example: 'Pérez', description: 'Apellido del usuario' })
  @IsString({ message: 'El apellido debe ser un string' })
  @IsNotEmpty({ message: 'El apellido es requerido' })
  last_name: string;

  @ApiPropertyOptional({
    example: '+521234567890',
    description: 'Teléfono del usuario (opcional)',
  })
  @IsString({ message: 'El teléfono debe ser un string' })
  @IsOptional()
  @Matches(/^[\d+#*\s()-]*$/, {
    message:
      'El teléfono solo puede contener números y los símbolos + # * ( ) -',
  })
  phone?: string;

  @ApiPropertyOptional({
    enum: ['STORE', 'ORGANIZATION'],
    description:
      'Fiscal scope inicial. STORE mantiene NIT/configuración DIAN por tienda; ORGANIZATION usa entidad fiscal consolidada.',
  })
  @IsOptional()
  @IsIn(['STORE', 'ORGANIZATION'] as any, {
    message: 'fiscal_scope must be STORE or ORGANIZATION',
  })
  fiscal_scope?: 'STORE' | 'ORGANIZATION';

  @ApiPropertyOptional({ type: IntendedPlanDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => IntendedPlanDto)
  intended_plan?: IntendedPlanDto;

  @ApiPropertyOptional({ type: SignupAttributionDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => SignupAttributionDto)
  signup_attribution?: SignupAttributionDto;
}
