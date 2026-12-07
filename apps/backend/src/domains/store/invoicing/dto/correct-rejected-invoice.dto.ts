import { PartialType, PickType } from '@nestjs/mapped-types';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsInt,
  IsOptional,
  Min,
  ValidateNested,
} from 'class-validator';
import {
  CreateFacturaInvoiceItemDto,
  CreateInvoiceDto,
} from './create-invoice.dto';

/**
 * QUI-1114 — line correction of a DIAN-rejected invoice.
 *
 * Only the line text and its unit code (the DIAN code of the unit sold) can be
 * corrected. Quantity, price, discount and taxes are NOT part of this DTO on
 * purpose: the sale and its payment are already recorded, and anything that
 * changes the amount charged goes through void + re-invoice (Rafael decision,
 * QUI-1114 option A). The global ValidationPipe runs with
 * `forbidNonWhitelisted`, so an amount field sent here is refused before it
 * reaches the service.
 *
 * Validators are inherited from `CreateFacturaInvoiceItemDto` (300-char
 * description limit of the invoice annex, 5-char UN/ECE unit code) so the
 * correction can never accept what creation would refuse.
 */
export class CorrectRejectedInvoiceItemDto extends PartialType(
  PickType(CreateFacturaInvoiceItemDto, ['description', 'unit_code'] as const),
) {
  @Type(() => Number)
  @IsInt({ message: 'id de la línea debe ser un número entero.' })
  @Min(1)
  id: number;
}

/**
 * QUI-1114 — correction of a DIAN-rejected invoice before resending it with the
 * SAME number: acquirer data, codes and descriptions; nothing that changes the
 * total charged.
 *
 * `customer_id` is deliberately absent: the holder of a numbered invoice does
 * not change (receivables and withholdings hang from it). When the invoice is
 * linked to a customer, its DIAN data comes from the customer record at resend
 * time (`resolveAcquirerIdentity`: record → snapshot), so those fields are
 * corrected in the customer record, not here.
 */
export class CorrectRejectedInvoiceDto extends PartialType(
  PickType(CreateInvoiceDto, [
    'customer_name',
    'customer_tax_id',
    'customer_document_type',
    'customer_verification_digit',
    'customer_tax_regime',
    'customer_person_type',
    'customer_fiscal_responsibilities',
    'customer_email',
    'customer_phone',
    'customer_address',
  ] as const),
) {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => CorrectRejectedInvoiceItemDto)
  items?: CorrectRejectedInvoiceItemDto[];
}
