import { Transform } from 'class-transformer';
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
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { SEGMENT_SEARCH_MAX_LENGTH } from '../segment-customer-search';

const toInt = ({ value }: { value: unknown }) =>
  value === undefined || value === null || value === ''
    ? undefined
    : Number(value);

/**
 * `filter` is validated by the segment compiler (closed catalog of fields and
 * operators), not field by field here: anything outside it is a 400.
 */
export class CreateCrmSegmentDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  description?: string | null;

  /**
   * `false` creates a manual segment: no rules, only customers added by hand
   * from their profile. Defaults to a rule segment.
   */
  @IsOptional()
  @IsBoolean()
  is_dynamic?: boolean;

  /** Required for a rule segment; ignored by a manual one. */
  @ValidateIf((dto: CreateCrmSegmentDto) => dto.is_dynamic !== false)
  @IsObject()
  filter?: Record<string, unknown>;
}

export class UpdateCrmSegmentDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  description?: string | null;

  @IsOptional()
  @IsObject()
  filter?: Record<string, unknown>;
}

/** Name of the manual copy that freezes a segment. */
export class FreezeCrmSegmentDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  description?: string | null;
}

/** Customers added to or removed from a segment by hand, at most 500. */
export class CrmSegmentMembersBulkDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @IsInt({ each: true })
  @Min(1, { each: true })
  customer_ids!: number[];
}

/** Emails, document numbers or phones read from an imported file. */
export class ImportCrmSegmentMembersDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(5000)
  @IsString({ each: true })
  @MaxLength(255, { each: true })
  identifiers!: string[];
}

export class PreviewCrmSegmentDto {
  @IsObject()
  filter!: Record<string, unknown>;
}

export class CrmSegmentCustomersQueryDto {
  @IsOptional()
  @Transform(toInt)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Transform(toInt)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  /** Name, document, phone or email of a customer, over the whole segment. */
  @IsOptional()
  @IsString()
  @MaxLength(SEGMENT_SEARCH_MAX_LENGTH)
  search?: string;
}

/** `customer_ids=1,2,3`: the customers of a list page (at most 100). */
export class CrmMembershipsQueryDto {
  @Transform(({ value }: { value: unknown }) =>
    String(value ?? '')
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)
      .map(Number),
  )
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @IsInt({ each: true })
  @Min(1, { each: true })
  customer_ids!: number[];
}

/**
 * QUI-1135: where a manual segment change is made from, so the customer
 * history shows it. `pipeline` needs the opportunity and `task` the task, both
 * of that customer; without a source the change is `manual` (the profile).
 * The stage rule (`stage_rule`) is applied by the server only.
 */
export class CrmSegmentChangeOriginDto {
  @IsOptional()
  @IsIn(['manual', 'pipeline', 'task'])
  source?: 'manual' | 'pipeline' | 'task';

  @IsOptional()
  @Transform(toInt)
  @IsInt()
  @Min(1)
  opportunity_id?: number;

  @IsOptional()
  @Transform(toInt)
  @IsInt()
  @Min(1)
  task_id?: number;
}
