import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
  Min,
} from 'class-validator';

/**
 * Onboarding del aliado (plan Vendix Factura API, P9 = A): NIT y razón social
 * de la empresa del aliado, plan elegido y aceptación de los términos del plan.
 * No pide datos de tienda ni de pago (H8, K8).
 */
export class SetupApiPartnerWizardDto {
  @ApiProperty({ example: 'Mi Empresa S.A.S.', description: 'Razón social' })
  @IsString()
  @MinLength(2)
  @MaxLength(200)
  legal_name: string;

  @ApiProperty({ example: '900123456-7', description: 'NIT del aliado' })
  @IsString()
  @MinLength(5)
  @MaxLength(32)
  tax_id: string;

  @ApiProperty({ example: 12, description: 'Plan de API elegido (is_api_plan)' })
  @IsInt()
  @Min(1)
  plan_id: number;

  @ApiPropertyOptional({
    description: 'El aliado marcó la casilla de los términos del plan',
  })
  @IsOptional()
  @IsBoolean()
  terms_accepted?: boolean;

  @ApiPropertyOptional({
    description: 'Versión de los términos del plan que el aliado leyó',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  terms_version?: number;
}
