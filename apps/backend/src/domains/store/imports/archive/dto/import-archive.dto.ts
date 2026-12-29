import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsIn, IsInt, IsISO8601, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';

export const IMPORT_ARCHIVE_MAX_LIMIT = 100;

/** `import_archive_entries.state`. */
export const IMPORT_ARCHIVE_STATES = ['loaded', 'reverted', 'erased', 'archive_only'] as const;
export type ImportArchiveState = (typeof IMPORT_ARCHIVE_STATES)[number];

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const trimmed = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/** A number, or nothing when it came empty: never 0. From `obj`, because the global pipe already made `''` a 0. */
const optionalNumber = ({ obj, key }: { obj: Record<string, unknown>; key: string }) => {
  const value = obj[key];
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'string') return value;
  return value.trim() === '' ? undefined : Number(value);
};

/** Never accepts a `store_id`: the store always comes from the request context. */
export class QueryImportArchivesDto {
  @ApiPropertyOptional({ description: 'Tipo de dato (`kind` de un conjunto)' })
  @IsOptional()
  @Matches(/^[a-z_]{1,40}$/, { message: 'El tipo de dato no es válido.' })
  kind?: string;

  @ApiPropertyOptional({ description: 'Sistema de origen (`source_system` de un conjunto)' })
  @IsOptional()
  @Matches(/^[a-z0-9_]{1,32}$/, { message: 'El sistema de origen no es válido.' })
  source_system?: string;

  @ApiPropertyOptional({ default: 1, minimum: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(10_000)
  page?: number = 1;

  @ApiPropertyOptional({ default: 20, maximum: IMPORT_ARCHIVE_MAX_LIMIT })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(IMPORT_ARCHIVE_MAX_LIMIT)
  limit?: number = 20;
}

/** What narrows the rows of a set or of a type: the same for the screen and for the Excel. */
export class ImportArchiveFilterDto {
  @ApiPropertyOptional({ example: '2025-01-01' })
  @IsOptional()
  @Matches(DAY, { message: 'La fecha inicial debe ser AAAA-MM-DD.' })
  @IsISO8601({ strict: true }, { message: 'La fecha inicial no existe.' })
  date_from?: string;

  @ApiPropertyOptional({ example: '2025-12-31' })
  @IsOptional()
  @Matches(DAY, { message: 'La fecha final debe ser AAAA-MM-DD.' })
  @IsISO8601({ strict: true }, { message: 'La fecha final no existe.' })
  date_to?: string;

  @ApiPropertyOptional({ description: 'Número de factura, recibo o comprobante completo' })
  @IsOptional()
  @Transform(trimmed)
  @IsString()
  @MaxLength(64)
  number?: string;

  @ApiPropertyOptional({ description: 'Documento completo del cliente, proveedor o tercero' })
  @IsOptional()
  @Transform(trimmed)
  @IsString()
  @MaxLength(64)
  document?: string;

  @ApiPropertyOptional({ description: 'Palabras completas del nombre del cliente, proveedor o tercero, en cualquier orden' })
  @IsOptional()
  @Transform(trimmed)
  @IsString()
  @MaxLength(120)
  name?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Transform(optionalNumber)
  @IsNumber({ maxDecimalPlaces: 4 }, { message: 'El total mínimo no es un número.' })
  total_min?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Transform(optionalNumber)
  @IsNumber({ maxDecimalPlaces: 4 }, { message: 'El total máximo no es un número.' })
  total_max?: number;

  @ApiPropertyOptional({ enum: IMPORT_ARCHIVE_STATES })
  @IsOptional()
  @IsIn(IMPORT_ARCHIVE_STATES)
  state?: ImportArchiveState;

  @ApiPropertyOptional({ description: 'Código del motivo (`reason` de una fila)' })
  @IsOptional()
  @Matches(/^[A-Za-z][A-Za-z0-9_]{0,63}$/, { message: 'El motivo no es válido.' })
  reason?: string;
}

export class SearchImportArchiveEntriesDto extends ImportArchiveFilterDto {
  @ApiPropertyOptional({ description: '`next_cursor` de la página anterior' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  cursor?: string;

  @ApiPropertyOptional({ default: 50, maximum: IMPORT_ARCHIVE_MAX_LIMIT })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(IMPORT_ARCHIVE_MAX_LIMIT)
  limit?: number = 50;
}
