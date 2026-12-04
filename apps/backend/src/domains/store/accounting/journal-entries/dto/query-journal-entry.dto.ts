import {
  IsString,
  IsOptional,
  IsNumber,
  IsDateString,
  IsIn,
  IsInt,
  MaxLength,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';
import { SOURCE_DOCUMENT_TYPES } from '../../source-documents/source-document-registry';

export class QueryJournalEntryDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  limit?: number = 10;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  sort_by?: string = 'created_at';

  @IsOptional()
  @IsString()
  sort_order?: 'asc' | 'desc' = 'desc';

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  fiscal_period_id?: number;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  entry_type?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  status?: string;

  @IsOptional()
  @IsDateString()
  date_from?: string;

  @IsOptional()
  @IsDateString()
  date_to?: string;

  // store_id is deprecated for /store/* endpoints (StorePrismaService auto-scopes
  // by the request context). However, /organization/accounting/journal-entries
  // reuses this DTO and accepts store_id as a per-store breakdown filter
  // (validated against the org via OrgAccountingScopeService). Keep optional.
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  store_id?: number;

  /**
   * FT1 · RT1.4: `without_source` = «Sin documento origen»; `manual` =
   * asientos manuales sin documento elegido.
   */
  @IsOptional()
  @IsIn(['without_source', 'manual'])
  source_status?: 'without_source' | 'manual';

  /** FT1 · RT1.3/RT2.1: asientos de un tipo de documento origen. */
  @IsOptional()
  @IsIn(Object.keys(SOURCE_DOCUMENT_TYPES))
  source_document_type?: string;

  /**
   * FT2 · RT2.1: número del documento origen («FE-1045»). Con
   * `source_document_type` también encuentra los asientos viejos cuyo origen
   * se resuelve al leer.
   */
  @IsOptional()
  @IsString()
  @MaxLength(80)
  source_document_number?: string;

  /** FT2 · RT2.1: código PUC; incluye sus subcuentas (1105 → 110505, 11050501…). */
  @IsOptional()
  @IsString()
  @MaxLength(20)
  account_code?: string;

  /** FT2 · RT2.1: tercero por NIT o nombre (nunca por id, DT-68). */
  @IsOptional()
  @IsString()
  @MaxLength(255)
  third_party?: string;

  /** FV6 fix1 (P-FV6.2 = A): centro de costo por su código (ADM, VEN…), nunca por id. */
  @IsOptional()
  @IsString()
  @MaxLength(20)
  cost_center?: string;

  /** FT2 · RT2.1: rango de montos sobre el total del asiento. */
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  amount_min?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  amount_max?: number;
}

/** FT2 · RT2.2: buscador de terceros por NIT o nombre. */
export class QueryThirdPartiesDto {
  @IsString()
  @MaxLength(100)
  search: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  limit?: number;

  /** Solo organización: acota a una tienda (las rutas de tienda lo ignoran). */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  store_id?: number;
}

/** FT1 · RT1.3: asientos de un documento (`GET …/journal-entries/by-source`). */
export class QueryEntriesBySourceDto {
  @IsIn(Object.keys(SOURCE_DOCUMENT_TYPES))
  document_type: string;

  @Type(() => Number)
  @IsInt()
  document_id: number;

  /** Solo organización: acota a una tienda (las rutas de tienda lo ignoran). */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  store_id?: number;
}

/** FT1 · RT1.5: buscador de documentos para el origen del asiento manual. */
export class QuerySourceDocumentsDto {
  @IsIn(Object.keys(SOURCE_DOCUMENT_TYPES))
  document_type: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @IsDateString()
  date_from?: string;

  @IsOptional()
  @IsDateString()
  date_to?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  limit?: number;

  /** Solo organización: acota a una tienda (las rutas de tienda lo ignoran). */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  store_id?: number;
}
