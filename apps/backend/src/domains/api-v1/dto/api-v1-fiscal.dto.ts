import { Type } from 'class-transformer';
import {
  IsEmail,
  IsIn,
  IsInt,
  IsISO8601,
  IsOptional,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/** Query of `GET /v1/invoices`, `/v1/credit-notes`, `/v1/debit-notes`. */
export class V1DocumentsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;

  /** Internal document status: draft, validated, sent, accepted, rejected… */
  @IsOptional()
  @IsIn(['draft', 'validated', 'sent', 'accepted', 'rejected', 'cancelled', 'voided'])
  status?: string;

  /** Issue date from (YYYY-MM-DD). */
  @IsOptional()
  @IsISO8601({ strict: true })
  date_from?: string;

  /** Issue date to (YYYY-MM-DD). */
  @IsOptional()
  @IsISO8601({ strict: true })
  date_to?: string;
}

/** Query of `GET /v1/invoices/{id}/dian-status`. */
export class V1DianStatusQueryDto {
  /** `true` also asks the DIAN now (by CUFE); default: stored state only. */
  @IsOptional()
  @IsIn(['true', 'false'])
  refresh?: 'true' | 'false';
}

/** Body of `POST /v1/invoices/{id}/email`. */
export class V1SendEmailDto {
  @IsEmail()
  @MaxLength(320)
  email!: string;
}
