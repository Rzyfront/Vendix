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
/** A day, optionally with the hour and minute (`YYYY-MM-DDTHH:mm`). */
export const CALENDAR_DAY =
  /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])(T([01]\d|2[0-3]):[0-5]\d)?$/;
const CALENDAR_DAY_MESSAGE = 'must be a date in YYYY-MM-DD or YYYY-MM-DDTHH:mm format';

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

/** Deepest page of the email lists (100 per page at most). */
export const MAX_EMAIL_PAGE = 1000;

export class CrmEmailsQueryDto extends CrmEmailsFilterDto {
  @IsOptional()
  @Transform(toInt)
  @IsInt()
  @Min(1)
  // r5 H16: no OFFSET deeper than 100 000 rows; narrow with filters instead.
  @Max(MAX_EMAIL_PAGE)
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
  // r5 H16: no OFFSET deeper than 100 000 rows; narrow with filters instead.
  @Max(MAX_EMAIL_PAGE)
  page?: number;

  @IsOptional()
  @Transform(toInt)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}
