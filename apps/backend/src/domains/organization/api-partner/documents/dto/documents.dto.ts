import { Type } from 'class-transformer';
import {
  IsDateString,
  IsIn,
  IsInt,
  IsOptional,
  Matches,
  Max,
  Min,
} from 'class-validator';

/** Document types a partner can emit through the API (invoice_type_enum). */
export const PARTNER_DOCUMENT_TYPES = [
  'sales_invoice',
  'credit_note',
  'debit_note',
  'export_invoice',
  'support_document',
  'support_adjustment_note',
  'pos_equivalent_document',
  'equivalent_adjustment_note',
] as const;

export const PARTNER_DIAN_STATUSES = [
  'pending',
  'accepted',
  'rejected',
  'error',
] as const;

const DATE = /^\d{4}-\d{2}-\d{2}(T([01]\d|2[0-3]):[0-5]\d)?$/;
const DATE_MESSAGE = (field: string) =>
  `${field} debe ser una fecha real con formato AAAA-MM-DD, con hora opcional (AAAA-MM-DDTHH:mm)`;

/** «Documentos» (S17): filters by comercio, type, DIAN status and dates. */
export class ListPartnerDocumentsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  store_id?: number;

  @IsOptional()
  @IsIn(PARTNER_DOCUMENT_TYPES as unknown as string[])
  invoice_type?: (typeof PARTNER_DOCUMENT_TYPES)[number];

  @IsOptional()
  @IsIn(PARTNER_DIAN_STATUSES as unknown as string[])
  dian_status?: (typeof PARTNER_DIAN_STATUSES)[number];

  /** `YYYY-MM-DD` or `YYYY-MM-DDTHH:mm`, inclusive, in the comercio timezone (America/Bogota across comercios). */
  @IsOptional()
  @Matches(DATE, { message: DATE_MESSAGE('date_from') })
  // `strict` rejects impossible days (2026-02-30, month 13) the regex lets through.
  @IsDateString({ strict: true }, { message: DATE_MESSAGE('date_from') })
  date_from?: string;

  /** `YYYY-MM-DD` or `YYYY-MM-DDTHH:mm`, inclusive, in the comercio timezone (America/Bogota across comercios). */
  @IsOptional()
  @Matches(DATE, { message: DATE_MESSAGE('date_to') })
  // `strict` rejects impossible days (2026-02-30, month 13) the regex lets through.
  @IsDateString({ strict: true }, { message: DATE_MESSAGE('date_to') })
  date_to?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}
