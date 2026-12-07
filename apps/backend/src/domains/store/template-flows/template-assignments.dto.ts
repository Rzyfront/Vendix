import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';
import {
  TEMPLATE_ASSIGNMENT_SCOPES,
  TEMPLATE_CHANNELS,
  TemplateAssignmentScope,
  TemplateChannel,
} from './template-flows.types';

export class QueryTemplateAssignmentsDto {
  @IsOptional()
  @IsIn(TEMPLATE_ASSIGNMENT_SCOPES as unknown as string[])
  scope?: TemplateAssignmentScope;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  scope_ref?: string;

  @IsOptional()
  @IsIn(TEMPLATE_CHANNELS as unknown as string[])
  channel?: TemplateChannel;
}

export class UpsertTemplateAssignmentDto {
  @IsIn(TEMPLATE_ASSIGNMENT_SCOPES as unknown as string[])
  scope!: TemplateAssignmentScope;

  @IsString()
  @MinLength(1)
  @MaxLength(100)
  scope_ref!: string;

  @IsIn(TEMPLATE_CHANNELS as unknown as string[])
  channel!: TemplateChannel;

  /** `null` removes the assignment. */
  @ValidateIf((_, value) => value !== null)
  @Type(() => Number)
  @IsInt()
  @Min(1)
  template_id!: number | null;

  @IsOptional()
  @IsBoolean()
  enabled?: boolean;
}
