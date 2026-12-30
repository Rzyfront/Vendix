import { Transform } from 'class-transformer';
import {
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
} from 'class-validator';

const Trim = () =>
  Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value));

/** Un archivo de cuenta de servicio pesa unos 2.400 caracteres. */
const MAX_FILE_LENGTH = 10_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MESSAGE = 'La fecha va como AAAA-MM-DD';
const ISSUER_MESSAGE = 'El ID del emisor son solo números, como aparece en Google';

export class CreateIssuerDto {
  @Trim()
  @IsString()
  @IsNotEmpty({ message: 'Escribe un nombre' })
  @MaxLength(80)
  label!: string;

  /** Vacío: el emisor de Vendix. */
  @IsOptional()
  @IsInt()
  @Min(1)
  organization_id?: number | null;

  @Trim()
  @IsString()
  @Matches(/^\d{5,30}$/, { message: ISSUER_MESSAGE })
  issuer_id!: string;

  /**
   * Contenido del archivo JSON de Google. El nombre termina en `_secret` a propósito:
   * así la auditoría lo tapa (`isAuditSecretKey`).
   */
  @IsString()
  @IsNotEmpty({ message: 'Sube el archivo de la clave' })
  @MaxLength(MAX_FILE_LENGTH, { message: 'Ese archivo no es una clave de Google' })
  service_account_secret!: string;

  /** Solo si a la clave se le puso fecha en Google. */
  @IsOptional()
  @Matches(DAY, { message: DAY_MESSAGE })
  @IsISO8601({ strict: true }, { message: DAY_MESSAGE })
  expires_on?: string | null;
}

export class UpdateIssuerDto {
  @Trim()
  @IsOptional()
  @IsString()
  @IsNotEmpty({ message: 'Escribe un nombre' })
  @MaxLength(80)
  label?: string;

  /** Para corregirlo mientras el emisor no tenga tarjetas guardadas. */
  @Trim()
  @IsOptional()
  @IsString()
  @Matches(/^\d{5,30}$/, { message: ISSUER_MESSAGE })
  issuer_id?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty({ message: 'Sube el archivo de la clave' })
  @MaxLength(MAX_FILE_LENGTH, { message: 'Ese archivo no es una clave de Google' })
  service_account_secret?: string;

  @IsOptional()
  @Matches(DAY, { message: DAY_MESSAGE })
  @IsISO8601({ strict: true }, { message: DAY_MESSAGE })
  expires_on?: string | null;
}
