import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Matches, Max, Min } from 'class-validator';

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

const DATE = /^\d{4}-\d{2}-\d{2}$/;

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

  /** `YYYY-MM-DD`, inclusive civil day in the comercio timezone (America/Bogota across comercios). */
  @IsOptional()
  @Matches(DATE)
  date_from?: string;

  /** `YYYY-MM-DD`, inclusive civil day in the comercio timezone (America/Bogota across comercios). */
  @IsOptional()
  @Matches(DATE)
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
