import { AUTO_ENTRIES_CHOICE_MAX } from '../accounting/auto-entries-choice';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { IMPORT_EXISTING_CHOICES, IMPORT_LIMITS } from '../contracts/import-decisions';
import {
  IMPORT_LARGE_MODES,
  IMPORT_MOVEMENT_KINDS,
  IMPORT_TARGET_KEYS,
  type ImportLargeMode,
  type ImportRowAction,
  type ImportRowChoice,
  type ImportRowStatus,
} from '../contracts/imports-contract';
import { IMPORT_MATCH_FILTERS, type ImportMatchFilter } from '../match/import-existing.types';

/**
 * DTOs of the editable preview (§7.6). Every mutation carries the `revision`
 * the client saw: a stale one answers 409 `IMPORT_RUN_REVISION_CONFLICT`.
 * Deep content (cells, layout ops, header fields) is validated by the service
 * against the table, because its shape depends on the table.
 */
export class RevisionDto {
  @ApiProperty({ minimum: 0 })
  @Type(() => Number)
  @IsInt()
  @Min(0)
  revision: number;
}

export class ImportLargeDto extends RevisionDto {
  @ApiProperty({ enum: IMPORT_LARGE_MODES })
  @IsIn(IMPORT_LARGE_MODES)
  mode: ImportLargeMode;
}

export class ImportRowsQueryDto {
  @ApiPropertyOptional({ minimum: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ minimum: 1, maximum: IMPORT_LIMITS.stagingPageSize })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page_size?: number;

  @ApiPropertyOptional({ enum: ['valid', 'warning', 'error', 'excluded'] })
  @IsOptional()
  @IsIn(['valid', 'warning', 'error', 'excluded'])
  status?: ImportRowStatus;

  @ApiPropertyOptional({ enum: ['create', 'update', 'skip', 'error'] })
  @IsOptional()
  @IsIn(['create', 'update', 'skip', 'error'])
  action?: ImportRowAction;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(64)
  error_code?: string;

  @ApiPropertyOptional({ description: 'Con `error_code`: solo las filas cuyo motivo es de este dato' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  error_field?: string;

  @ApiPropertyOptional({ description: 'Con `error_code`: solo las filas con ese mismo mensaje' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  error_message?: string;

  @ApiPropertyOptional({
    enum: IMPORT_MATCH_FILTERS,
    description: '`existing`: «Ya existe» · `possible`: «Posible repetido» · `other_store`: cliente de otra tienda de la organización · `none`: no repite nada',
  })
  @IsOptional()
  @IsIn(IMPORT_MATCH_FILTERS)
  match?: ImportMatchFilter;

  @ApiPropertyOptional({ description: '«Solo filas con dudas»: las que la lectura del documento no vio con seguridad' })
  @IsOptional()
  @Transform(({ obj }) => obj.doubtful === true || obj.doubtful === 'true')
  @IsBoolean()
  doubtful?: boolean;

  @ApiPropertyOptional({ description: 'Solo las filas que se repiten dentro del archivo, juntas' })
  @IsOptional()
  @Transform(({ obj }) => obj.repeated === true || obj.repeated === 'true')
  @IsBoolean()
  repeated?: boolean;
}

export class EditRowDto extends RevisionDto {
  @ApiPropertyOptional({ description: 'Optimistic lock of the row' })
  @IsOptional()
  @IsInt()
  @Min(0)
  row_version?: number;

  @ApiProperty({ description: 'Column ref → new value (`null` removes the edit)' })
  @IsObject()
  cells: Record<string, string | null>;
}

export class SetExistingChoiceDto extends RevisionDto {
  @ApiProperty({
    enum: IMPORT_EXISTING_CHOICES,
    description: '`keep`: dejar como está · `update`: solo lo que trae el archivo · `replace`: también limpia las celdas vacías · `create_separate`: otro registro, con su propio código o documento',
  })
  @IsIn(IMPORT_EXISTING_CHOICES)
  choice: ImportRowChoice;
}

export class SetExistingChoicesDto extends SetExistingChoiceDto {
  @ApiPropertyOptional({ enum: ['existing', 'possible', 'other_store'], description: 'Solo los repetidos de ese grupo; sin él, todos los de la tabla' })
  @IsOptional()
  @IsIn(['existing', 'possible', 'other_store'])
  match?: Exclude<ImportMatchFilter, 'none'>;
}

export class RowFilterDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  error_code: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(16)
  column?: string;

  @ApiPropertyOptional({ description: 'Solo las filas con ese mismo mensaje' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  message?: string;

  @ApiPropertyOptional({ nullable: true, description: 'Dato del motivo cuando no tiene columna; `null`: el motivo es de toda la fila' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  field?: string | null;
}

export class ExcludeRowsByErrorDto extends RevisionDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  error_code: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(16)
  column?: string;
}

export class BulkSetDto {
  @ApiProperty()
  @IsString()
  @MaxLength(16)
  column: string;

  @ApiProperty()
  @IsString()
  @MaxLength(2_000)
  value: string;
}

export class BulkRowsDto extends RevisionDto {
  @ApiProperty({ type: RowFilterDto })
  @ValidateNested()
  @Type(() => RowFilterDto)
  filter: RowFilterDto;

  @ApiPropertyOptional({ type: BulkSetDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => BulkSetDto)
  set?: BulkSetDto;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  exclude?: boolean;
}

export class AddRowsDto extends RevisionDto {
  @ApiPropertyOptional({ minimum: 1, maximum: 100 })
  @IsOptional()
  @IsInt()
  @Min(1)
  count?: number;
}

export class SetColumnDto extends RevisionDto {
  @ApiProperty({ nullable: true, description: 'Field key, or `null` / `ignore` to leave the column out' })
  @ValidateIf((o: SetColumnDto) => o.field !== null)
  @IsString()
  @MaxLength(64)
  field: string | null;
}

export class MoveTableDto extends RevisionDto {
  @ApiProperty({ nullable: true, enum: IMPORT_TARGET_KEYS })
  @ValidateIf((o: MoveTableDto) => o.target_key !== null)
  @IsIn(IMPORT_TARGET_KEYS)
  target_key: string | null;

  @ApiPropertyOptional({ nullable: true, enum: IMPORT_MOVEMENT_KINDS })
  @IsOptional()
  @ValidateIf((o: MoveTableDto) => o.movement !== null)
  @IsIn(IMPORT_MOVEMENT_KINDS)
  movement?: string | null;
}

export class SetMovementDto extends RevisionDto {
  @ApiProperty({ enum: IMPORT_MOVEMENT_KINDS })
  @IsIn(IMPORT_MOVEMENT_KINDS)
  movement: string;
}

export class SetRelationDto extends RevisionDto {
  @ApiProperty()
  @IsString()
  @MaxLength(16)
  column: string;

  @ApiProperty({ nullable: true, description: 'Target table/entity, `null` removes the relation' })
  @ValidateIf((o: SetRelationDto) => o.to_target !== null)
  @IsString()
  @MaxLength(40)
  to_target: string | null;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @ValidateIf((o: SetRelationDto) => o.to_field !== null)
  @IsString()
  @MaxLength(64)
  to_field?: string | null;
}

/** «18 coinciden · 6 nuevas» before saving the relation. */
export class RelationPreviewQueryDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(16)
  column: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(40)
  to_target: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  to_field: string;
}

export class SetLayoutDto extends RevisionDto {
  @ApiProperty({ type: [Object], description: 'header_row | merge | split | drop_rows | parse' })
  @IsArray()
  @ArrayMaxSize(50)
  ops: unknown[];
}

export class SetHeaderDto extends RevisionDto {
  @ApiProperty({ description: 'Header field → { value } | { header_key } | null' })
  @IsObject()
  fields: Record<string, { value?: string; header_key?: string }>;
}

export class CreateManualTableDto extends RevisionDto {
  /** Checked by the service: a missing or unknown module answers 422 `IMPORT_ROW_INVALID` (§7.6). */
  @ApiProperty({ enum: IMPORT_TARGET_KEYS })
  @IsOptional()
  @IsString()
  target_key?: string;

  @ApiPropertyOptional({ nullable: true, enum: IMPORT_MOVEMENT_KINDS })
  @IsOptional()
  @ValidateIf((o: CreateManualTableDto) => o.movement !== null)
  @IsIn(IMPORT_MOVEMENT_KINDS)
  movement?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(1)
  source_id?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  page?: number;
}

export class ExcludePagesDto extends RevisionDto {
  @ApiProperty({ type: [Number] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(IMPORT_LIMITS.maxPagesTotal)
  @IsInt({ each: true })
  pages: number[];
}

export class DecideDto extends RevisionDto {
  /** Long: the groups of initial stock to revert, by day and store, go in the answer (§6.5.1). */
  @ApiProperty()
  @IsString()
  @MaxLength(AUTO_ENTRIES_CHOICE_MAX)
  value: string;

  @ApiPropertyOptional({ description: 'Typed confirmation of risky choices (CARGAR)' })
  @IsOptional()
  @IsString()
  @MaxLength(20)
  typed_confirmation?: string;
}

export class ConfirmImportRunDto extends RevisionDto {
  @ApiPropertyOptional({ description: 'Required when rows were read by AI' })
  @IsOptional()
  @IsBoolean()
  ai_review_ack?: boolean;

  @ApiPropertyOptional({ description: 'Load the valid rows and skip the rows with errors' })
  @IsOptional()
  @IsBoolean()
  skip_invalid?: boolean;
}

const SHA256 = /^[a-f0-9]{64}$/;

export class ImportUploadUrlDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  file_name: string;

  @ApiProperty()
  @IsInt()
  @Min(1)
  size_bytes: number;

  @ApiProperty()
  @IsString()
  @MaxLength(127)
  mime: string;

  @ApiProperty()
  @Matches(SHA256)
  sha256: string;

  @ApiPropertyOptional({ description: 'Corrected file of this source' })
  @IsOptional()
  @IsInt()
  @Min(1)
  replaces_source_id?: number;
}

export class ImportSmallUploadDto {
  @ApiPropertyOptional()
  @IsOptional()
  @Matches(SHA256)
  sha256?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  replaces_source_id?: number;
}

export class ImportVexAttachmentDto {
  @ApiProperty({ description: 'Chat attachment handle (`att_<id>`)' })
  @IsString()
  @Matches(/^(?:att_)?\d{1,15}$/)
  attachment_id: string;
}
