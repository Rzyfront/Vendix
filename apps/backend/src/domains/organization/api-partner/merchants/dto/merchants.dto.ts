import { Type } from 'class-transformer';
import {
  IsEmail,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export const MERCHANT_TAX_REGIMES = [
  'COMUN',
  'SIMPLIFICADO',
  'GRAN_CONTRIBUYENTE',
] as const;

/** Listado de comercios del aliado: búsqueda `q` por NIT o nombre. */
export class ListMerchantsQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

/** Agregar comercio (S4): NIT, razón social, régimen, correo y celular. */
export class CreateMerchantDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  @Matches(/\d/, { message: 'El NIT debe contener números' })
  nit: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  legal_name: string;

  @IsIn(MERCHANT_TAX_REGIMES as unknown as string[])
  tax_regime: (typeof MERCHANT_TAX_REGIMES)[number];

  @IsEmail()
  @MaxLength(255)
  email: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(30)
  phone: string;
}
