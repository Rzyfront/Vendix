import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';

const META_ID = /^\d{5,30}$/;
const META_ID_MESSAGE = 'Usa solo números: es el identificador que muestra Meta';

export class UpdateVendixWhatsappConfigDto {
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  /** Consultas por el chat. */
  @IsOptional()
  @IsBoolean()
  assistant_enabled?: boolean;

  /** Aprobar cambios por el chat. */
  @IsOptional()
  @IsBoolean()
  approvals_enabled?: boolean;

  @IsOptional()
  @Matches(META_ID, { message: META_ID_MESSAGE })
  app_id?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  app_secret?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  verify_token?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(1000)
  access_token?: string;

  @IsOptional()
  @Matches(META_ID, { message: META_ID_MESSAGE })
  waba_id?: string;

  @IsOptional()
  @Matches(META_ID, { message: META_ID_MESSAGE })
  phone_number_id?: string;

  @IsOptional()
  @Matches(/^\+[1-9]\d{7,14}$/, { message: 'Escribe el número con el indicativo, por ejemplo +57…' })
  display_phone_number?: string;

  @IsOptional()
  @Matches(/^v\d{1,3}\.\d$/, { message: 'La versión tiene la forma v23.0' })
  graph_version?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(1_000_000)
  default_monthly_limit?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 6 })
  @Min(0)
  @Max(1)
  price_per_message?: number;
}

export class UpdateVendixWhatsappStoreDto {
  /** Vendix apaga el canal para esta tienda. */
  @IsOptional()
  @IsBoolean()
  blocked?: boolean;

  /** `null` = el tope general. */
  @IsOptional()
  @ValidateIf((dto: UpdateVendixWhatsappStoreDto) => dto.monthly_limit !== null)
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(1_000_000)
  monthly_limit?: number | null;
}
