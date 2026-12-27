import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsOptional, ValidateNested } from 'class-validator';
import {
  IMPORT_MOVEMENT_KINDS,
  IMPORT_TARGET_KEYS,
  type ImportTargetKey,
  type MovementKind,
} from '../contracts/imports-contract';

/** Module (and movement) preset by the «Importar» button of a module (S2). */
export class ImportRunContextDto {
  @ApiProperty({ enum: IMPORT_TARGET_KEYS })
  @IsIn(IMPORT_TARGET_KEYS)
  module: ImportTargetKey;

  @ApiPropertyOptional({ enum: IMPORT_MOVEMENT_KINDS })
  @IsOptional()
  @IsIn(IMPORT_MOVEMENT_KINDS)
  movement?: MovementKind;

  /** `organization`: opened from the organization panel (SP33); only for its own target. */
  @ApiPropertyOptional({ enum: ['store', 'organization'] })
  @IsOptional()
  @IsIn(['store', 'organization'])
  scope?: 'store' | 'organization';
}

/**
 * `POST store/imports`. The store, organization, user and origin come from the
 * context, never from the body. Files, Vex attachments and pasted text are
 * added by the upload unit (f0-15) and the analysis pipeline (f1-07).
 */
export class CreateImportRunDto {
  @ApiPropertyOptional({ type: ImportRunContextDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => ImportRunContextDto)
  context?: ImportRunContextDto;
}
