import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { Transform } from 'class-transformer';
import {
  CRM_EMAIL_ORIGINS,
  CRM_EMAIL_STATUS_FILTERS,
  CrmEmailOrigin,
  CrmEmailStatusFilter,
} from '../crm-email-filters';

/** Calendar day `YYYY-MM-DD` with a real month and day. */
export const CALENDAR_DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const CALENDAR_DAY_MESSAGE = 'must be a date in YYYY-MM-DD format';

const toInt = ({ value }: { value: unknown }) =>
  value === undefined || value === null || value === ''
    ? undefined
    : Number(value);

const trimmed = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() || undefined : value;

/**
 * Filters of the sent emails (plan S10). Dates are days of the store's
 * timezone; `q` matches the subject or the recipient.
 */
export class CrmEmailsFilterDto {
  @IsOptional()
  @IsIn(CRM_EMAIL_ORIGINS)
  origin?: CrmEmailOrigin;

  @IsOptional()
  @IsIn(CRM_EMAIL_STATUS_FILTERS)
  status?: CrmEmailStatusFilter;

  @IsOptional()
  @Matches(CALENDAR_DAY, { message: `date_from ${CALENDAR_DAY_MESSAGE}` })
  date_from?: string;

  @IsOptional()
  @Matches(CALENDAR_DAY, { message: `date_to ${CALENDAR_DAY_MESSAGE}` })
  date_to?: string;

  @IsOptional()
  @Transform(trimmed)
  @IsString()
  @MaxLength(120)
  q?: string;

  @IsOptional()
  @Transform(toInt)
  @IsInt()
  @Min(1)
  customer_id?: number;
}

export class CrmEmailsQueryDto extends CrmEmailsFilterDto {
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

/** Emails of one customer (customer profile): the customer comes from the route. */
export class CustomerCrmEmailsQueryDto {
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
