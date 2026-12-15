import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';

export const CRM_TASK_STATUSES = ['pending', 'done', 'cancelled'] as const;
export type CrmTaskStatus = (typeof CRM_TASK_STATUSES)[number];

/** Due windows, measured in the store's timezone. */
export const CRM_TASK_DUE_FILTERS = ['overdue', 'today', 'week'] as const;
export type CrmTaskDueFilter = (typeof CRM_TASK_DUE_FILTERS)[number];

const toInt = ({ value }: { value: unknown }) =>
  value === undefined || value === null || value === ''
    ? undefined
    : Number(value);

/** Max support people of one task. */
export const CRM_TASK_MAX_SUPPORTERS = 10;

/** Max user ids accepted in a comma-separated `assigned` filter. */
export const CRM_TASK_ASSIGNED_MAX_IDS = 50;

/**
 * Shared pattern of the `assigned` filter (list and counters): `me`,
 * `unassigned`, `all`, a user id or up to {@link CRM_TASK_ASSIGNED_MAX_IDS}
 * comma-separated ids without spaces (`12,15,19`).
 */
export const CRM_TASK_ASSIGNED_PATTERN = new RegExp(
  `^(me|unassigned|all|\\d+(?:,\\d+){0,${CRM_TASK_ASSIGNED_MAX_IDS - 1}})$`,
);
export const CRM_TASK_ASSIGNED_MESSAGE =
  'assigned must be me, unassigned, all, a user id, or a comma-separated list of up to 50 user ids without spaces';

/**
 * Counters of the tasks screen. With `assigned` they count the same tasks the
 * list shows for that filter; without it, everything the viewer can see.
 */
export class CrmTaskStatsQueryDto {
  /** `me`, `unassigned`, `all`, a user id, or a comma-separated list of up to 50 ids. */
  @IsOptional()
  @Matches(CRM_TASK_ASSIGNED_PATTERN, { message: CRM_TASK_ASSIGNED_MESSAGE })
  assigned?: string;
}

/** Search of the support picker: active staff of the store by name. */
export class CrmTaskStaffQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;
}

export class CrmTasksQueryDto {
  /** `me`, `unassigned`, `all`, a user id, or a comma-separated list of up to 50 ids. */
  @IsOptional()
  @Matches(CRM_TASK_ASSIGNED_PATTERN, { message: CRM_TASK_ASSIGNED_MESSAGE })
  assigned?: string;

  @IsOptional()
  @IsIn(CRM_TASK_STATUSES)
  status?: CrmTaskStatus;

  @IsOptional()
  @IsIn(CRM_TASK_DUE_FILTERS)
  due?: CrmTaskDueFilter;

  @IsOptional()
  @Transform(toInt)
  @IsInt()
  @Min(1)
  customer_id?: number;

  @IsOptional()
  @Transform(toInt)
  @IsInt()
  @Min(1)
  opportunity_id?: number;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;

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
}

export class CreateCrmTaskDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  title!: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  description?: string;

  @IsOptional()
  @IsISO8601({ strict: true })
  due_at?: string;

  /** Defaults to the creator. */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsInt()
  @Min(1)
  assigned_user_id?: number | null;

  @IsOptional()
  @IsInt()
  @Min(1)
  customer_id?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  opportunity_id?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  conversation_id?: number;

  /** Support people: active staff; the assignee is dropped from the list. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(CRM_TASK_MAX_SUPPORTERS)
  @IsInt({ each: true })
  @Min(1, { each: true })
  support_user_ids?: number[];

  /**
   * Stage the linked opportunity moves to when the task is completed. Needs
   * `opportunity_id`; an active, non-lost stage of its board.
   */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsInt()
  @Min(1)
  move_to_stage_id?: number | null;
}

/** Max length of the outcome note written when completing a task. */
export const CRM_TASK_OUTCOME_NOTE_MAX = 5000;

/**
 * Follow-up task created in the same step that completes another one. It
 * keeps the customer and the opportunity of the completed task; the assignee
 * defaults to the completed task's assignee (to the viewer when they may not
 * assign it to someone else).
 */
export class CompleteCrmNextTaskDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  title!: string;

  @IsOptional()
  @IsISO8601({ strict: true })
  due_at?: string;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsInt()
  @Min(1)
  assigned_user_id?: number | null;
}

/**
 * Body of `POST /:id/complete`, optional. Empty, the task is just completed.
 * With both fields (a task that moves nothing, the seller chose on the spot),
 * completing it also moves that open opportunity of the task's customer to
 * that stage. One without the other is rejected.
 *
 * QUI-1221: `outcome_note` («¿Qué pasó?») is saved on the task and
 * `next_task` creates the follow-up task, both in the same transaction that
 * completes it.
 */
export class CompleteCrmTaskDto {
  @IsOptional()
  @IsString()
  @MaxLength(CRM_TASK_OUTCOME_NOTE_MAX)
  outcome_note?: string;

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => CompleteCrmNextTaskDto)
  next_task?: CompleteCrmNextTaskDto;

  @ValidateIf(
    (dto: CompleteCrmTaskDto) =>
      dto.opportunity_id !== undefined || dto.move_to_stage_id !== undefined,
  )
  @IsInt()
  @Min(1)
  opportunity_id?: number;

  @ValidateIf(
    (dto: CompleteCrmTaskDto) =>
      dto.opportunity_id !== undefined || dto.move_to_stage_id !== undefined,
  )
  @IsInt()
  @Min(1)
  move_to_stage_id?: number;
}

/**
 * `null` clears `description`, `due_at`, `assigned_user_id` or
 * `move_to_stage_id`.
 */
export class UpdateCrmTaskDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  title?: string;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @MaxLength(5000)
  description?: string | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsISO8601({ strict: true })
  due_at?: string | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsInt()
  @Min(1)
  assigned_user_id?: number | null;

  @IsOptional()
  @IsIn(CRM_TASK_STATUSES)
  status?: CrmTaskStatus;

  /** Replaces the whole set of support people. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(CRM_TASK_MAX_SUPPORTERS)
  @IsInt({ each: true })
  @Min(1, { each: true })
  support_user_ids?: number[];

  /** `null` stops the task from moving its opportunity. */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsInt()
  @Min(1)
  move_to_stage_id?: number | null;
}
