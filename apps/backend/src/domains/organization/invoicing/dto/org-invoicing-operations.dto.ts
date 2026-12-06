import { OmitType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, Min } from 'class-validator';

import { CreateInvoiceDto } from '../../../store/invoicing/dto/create-invoice.dto';
import {
  CreateCreditNoteDto,
  CreateDebitNoteDto,
} from '../../../store/invoicing/credit-notes/dto/create-credit-note.dto';

/**
 * F7 · F7-R9: the store's `CreateInvoiceDto` plus the establishment that
 * issues the document. `store_id` is mandatory: emission is always judged
 * with the chosen store's resolution and plan (F7-R3, R5/R6), never "all".
 */
export class OrgCreateInvoiceDto extends CreateInvoiceDto {
  @Type(() => Number)
  @IsInt({ message: 'Elige el establecimiento que emite el documento.' })
  @Min(1, { message: 'Elige el establecimiento que emite el documento.' })
  store_id!: number;
}

/**
 * Notes are issued by the store of the source invoice (DT-9), taken from the
 * `:id` of the route, so the body does not repeat `related_invoice_id`.
 */
export class OrgCreateCreditNoteDto extends OmitType(CreateCreditNoteDto, [
  'related_invoice_id',
] as const) {}

export class OrgCreateDebitNoteDto extends OmitType(CreateDebitNoteDto, [
  'related_invoice_id',
] as const) {}
