import {
  IsDateString,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';

/** `YYYY-MM-DD` or `YYYY-MM-DDTHH:mm`, store wall clock. */
const LOCAL_DATE = /^\d{4}-\d{2}-\d{2}(T([01]\d|2[0-3]):[0-5]\d)?$/;
const DATE_MESSAGE = (field: string) =>
  `${field} debe ser una fecha real con formato AAAA-MM-DD, con hora opcional (AAAA-MM-DDTHH:mm)`;

/**
 * Query of `GET /store/withholding-tax/received-certificates` (QUI-576): sales
 * where a withholding agent customer withheld (role='suffered') and whether
 * their withholding certificate was attached. The store comes from the request
 * context (scoped prisma), never from the client.
 */
export class ReceivedCertificatesQueryDto {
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

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  customer_id?: number;

  /** Order number or customer name/document. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  search?: string;

  /** Sale date from (inclusive), `YYYY-MM-DD` or `YYYY-MM-DDTHH:mm` in the store timezone. */
  @IsOptional()
  @Matches(LOCAL_DATE, { message: DATE_MESSAGE('date_from') })
  // `strict` rejects impossible days (2026-02-30) the regex lets through.
  @IsDateString({ strict: true }, { message: DATE_MESSAGE('date_from') })
  date_from?: string;

  /** Sale date to (inclusive), `YYYY-MM-DD` or `YYYY-MM-DDTHH:mm` in the store timezone. */
  @IsOptional()
  @Matches(LOCAL_DATE, { message: DATE_MESSAGE('date_to') })
  // `strict` rejects impossible days (2026-02-30) the regex lets through.
  @IsDateString({ strict: true }, { message: DATE_MESSAGE('date_to') })
  date_to?: string;

  /** `with` = has a certificate, `without` = still missing. */
  @IsOptional()
  @IsIn(['with', 'without'])
  status?: 'with' | 'without';
}
