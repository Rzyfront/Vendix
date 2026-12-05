import { OmitType } from '@nestjs/mapped-types';
import { IsInt, IsOptional, Min, ValidateIf } from 'class-validator';
import { Transform } from 'class-transformer';

import { QueryJournalEntryDto } from '../../../../store/accounting/journal-entries/dto/query-journal-entry.dto';
import {
  OrgEstablishmentFilter,
  toEstablishmentFilter,
} from '../../../reports/dto/org-financial-report-query.dto';

/**
 * Libro diario de la organización (F9-R2): same filters as the store list,
 * with `store_id` = a store, `'none'` («Sin establecimiento (organización)»)
 * or absent («Todos (consolidado)»).
 */
export class OrgQueryJournalEntryDto extends OmitType(QueryJournalEntryDto, [
  'store_id',
] as const) {
  @IsOptional()
  @Transform(({ value }) => toEstablishmentFilter(value))
  @ValidateIf((_, value) => value !== 'none')
  @IsInt({ message: 'store_id debe ser una tienda o "none".' })
  @Min(1)
  store_id?: OrgEstablishmentFilter;
}
