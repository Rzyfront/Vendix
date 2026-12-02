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
import { Transform, Type } from 'class-transformer';

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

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

  /** Sale date from (inclusive), `YYYY-MM-DD` in the store timezone. */
  @IsOptional()
  @Matches(DATE_ONLY, { message: 'date_from debe tener el formato YYYY-MM-DD' })
  date_from?: string;

  /** Sale date to (inclusive), `YYYY-MM-DD` in the store timezone. */
  @IsOptional()
  @Matches(DATE_ONLY, { message: 'date_to debe tener el formato YYYY-MM-DD' })
  date_to?: string;

  /** `with` = has a certificate, `without` = still missing. */
  @IsOptional()
  @IsIn(['with', 'without'])
  status?: 'with' | 'without';
}
