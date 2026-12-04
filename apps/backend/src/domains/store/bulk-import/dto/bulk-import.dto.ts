import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  Matches,
} from 'class-validator';
import {
  BULK_IMPORT_ENTITIES,
  BULK_IMPORT_MAX_RECORDS,
  BULK_IMPORT_MODES,
  ORPHAN_VARIANT_POLICIES,
  SERVICE_IMPORT_KINDS,
  UNIQUENESS_RULES,
  type BulkImportEntity,
  type BulkImportMode,
  type OrphanVariantPolicy,
  type ServiceImportKind,
  type UniquenessRule,
} from '../bulk-import.types';

export class BulkMapColumnsDto {
  @ApiProperty({ enum: BULK_IMPORT_ENTITIES, description: 'Entidad objetivo de la carga masiva.' })
  @IsIn(BULK_IMPORT_ENTITIES)
  entity!: BulkImportEntity;

  @ApiPropertyOptional({ description: 'Identificador del archivo adjunto en el chat (ej. att_42).' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  attachment_id?: string;

  @ApiPropertyOptional({ description: 'Nombre de la hoja en el Excel (si tiene varias).' })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  sheet?: string;

  @ApiPropertyOptional({ description: 'Filas inline cuando los datos vienen en el mensaje (máximo 500).' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(BULK_IMPORT_MAX_RECORDS)
  rows?: Record<string, unknown>[];

  @ApiPropertyOptional({ description: 'Desplazamiento inicial de filas (0-based) para archivos con más de 500 registros.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  row_offset?: number;

  @ApiPropertyOptional({ description: 'Cantidad máxima de filas a inspeccionar (hasta 500).' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(BULK_IMPORT_MAX_RECORDS)
  row_limit?: number;
}

export class BulkDryRunDto {
  @ApiPropertyOptional({ description: 'Identificador del archivo adjunto en el chat (ej. att_42).' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  attachment_id?: string;

  @ApiPropertyOptional({ description: 'Filas inline cuando no se usa archivo adjunto (máximo 500).' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(BULK_IMPORT_MAX_RECORDS)
  rows?: Record<string, unknown>[];

  @ApiPropertyOptional({ description: 'Hoja específica del archivo Excel.' })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  sheet?: string;

  @ApiPropertyOptional({ enum: BULK_IMPORT_MODES, default: 'create', description: 'Modo de carga: create, update o upsert.' })
  @IsOptional()
  @IsIn(BULK_IMPORT_MODES)
  mode?: BulkImportMode;

  @ApiPropertyOptional({ description: 'Mapa explícito columna_archivo -> campo_canónico.' })
  @IsOptional()
  @IsObject()
  column_mapping?: Record<string, string>;

  @ApiPropertyOptional({ enum: UNIQUENESS_RULES, default: 'reject', description: 'Regla para claves duplicadas en el archivo: reject, suffix, skip o update.' })
  @IsOptional()
  @IsIn(UNIQUENESS_RULES)
  uniqueness_rule?: UniquenessRule;

  @ApiPropertyOptional({ enum: ORPHAN_VARIANT_POLICIES, default: 'ask', description: 'Política para filas de variante sin producto padre: ask, create_standalone o discard.' })
  @IsOptional()
  @IsIn(ORPHAN_VARIANT_POLICIES)
  orphan_variant_policy?: OrphanVariantPolicy;

  @ApiPropertyOptional({ enum: SERVICE_IMPORT_KINDS, default: 'auto', description: 'Para servicios: auto, plan (planes de servicio) o station (estaciones de servicio).' })
  @IsOptional()
  @IsIn(SERVICE_IMPORT_KINDS)
  service_kind?: ServiceImportKind;

  @ApiPropertyOptional({ description: 'Nombre de menú por defecto para platos si la columna Menú no viene en el archivo.' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  default_menu_name?: string;

  @ApiPropertyOptional({ description: 'Nombre de sección por defecto para platos si la columna Sección no viene en el archivo.' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  default_section_name?: string;

  @ApiPropertyOptional({ description: 'Si es true, crea automáticamente los platos que no existan aún en el catálogo de productos.' })
  @IsOptional()
  @IsBoolean()
  create_missing_dishes?: boolean;

  @ApiPropertyOptional({ description: 'Desplazamiento inicial de filas (0-based) para archivos con más de 500 registros.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  row_offset?: number;

  @ApiPropertyOptional({ description: 'Límite de filas por sesión (máximo 500).' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(BULK_IMPORT_MAX_RECORDS)
  row_limit?: number;

  @ApiPropertyOptional({ description: 'Solo asientos: fecha de corte (AAAA-MM-DD) de los saldos iniciales; todas las filas forman un único asiento en esa fecha.' })
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  opening_balance_date?: string;
}

export class BulkApplySessionDto {
  @ApiProperty({ description: 'Identificador de la sesión de carga masiva devuelto por la validación previa.' })
  @IsString()
  @MaxLength(80)
  session_id!: string;

  @ApiPropertyOptional({ description: 'Clave de idempotencia para evitar aplicar la misma página dos veces.' })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  idempotency_key?: string;

  @ApiPropertyOptional({ description: 'Índice inicial de la página dentro de la sesión (0-based).' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number;

  @ApiPropertyOptional({ description: 'Cantidad máxima de registros a aplicar en esta llamada (1..500).' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(BULK_IMPORT_MAX_RECORDS)
  limit?: number;

  @ApiPropertyOptional({ description: 'Si es true, aplica únicamente las filas válidas y omite las rechazadas.', default: true })
  @IsOptional()
  @IsBoolean()
  skip_invalid?: boolean;

  @ApiPropertyOptional({ enum: ORPHAN_VARIANT_POLICIES, description: 'Resolución confirmada para variantes huérfanas (create_standalone o discard).' })
  @IsOptional()
  @IsIn(ORPHAN_VARIANT_POLICIES)
  orphan_variant_policy?: OrphanVariantPolicy;

  @ApiPropertyOptional({ description: 'Confirmación explícita de carga inicial de stock en la ubicación por defecto.' })
  @IsOptional()
  @IsBoolean()
  initial_load_ack?: boolean;
}
