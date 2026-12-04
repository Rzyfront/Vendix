import { Type } from 'class-transformer';
import {
  IsEmail,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { NitDvMatches } from '../../../common/validators/nit-dv.validator';
import { SupplierAddressDto } from '../../store/inventory/suppliers/dto/create-supplier.dto';
import {
  CreateInvoiceDto,
  DIAN_IDENTIFICATION_TYPE_CODES,
} from '../../store/invoicing/dto/create-invoice.dto';
import { DIAN_ID_TYPES } from '../../store/invoicing/providers/dian-direct/constants/dian-document-types';

/**
 * Seller of a `/v1` support document sent inline (additive to the invoice
 * body). The support document's buyer is the key's store; the seller is a
 * supplier not obliged to invoice. Minimal rules, the same the suppliers
 * module and the invoice acquirer already apply: DIAN identification code,
 * number without DV, DV checked with the DIAN modulo 11 (`NitDvMatches`).
 * The supplier of the store with the same `tax_id` is reused; otherwise one
 * is created with these data.
 */
export class V1SupportSupplierDto {
  @IsString({ message: 'El nombre del proveedor debe ser texto.' })
  @IsNotEmpty({ message: 'El nombre del proveedor es obligatorio.' })
  @MaxLength(255)
  name!: string;

  /** DIAN identification type code (31 NIT, 13 cédula, 22 cédula de extranjería…). */
  @IsIn(DIAN_IDENTIFICATION_TYPE_CODES as string[], {
    message:
      'document_type debe ser un código DIAN de tipo de identificación (31 NIT, 13 cédula, 22 cédula de extranjería…).',
  })
  document_type!: string;

  @IsString({ message: 'tax_id debe ser texto.' })
  @IsNotEmpty({ message: 'tax_id es obligatorio.' })
  @MaxLength(50)
  @Matches(/^[0-9A-Za-z]+$/, {
    message:
      'tax_id va sin puntos, guiones ni dígito de verificación; el DV va en verification_digit.',
  })
  tax_id!: string;

  @IsOptional()
  @Matches(/^\d$/, { message: 'verification_digit debe ser un solo dígito.' })
  @NitDvMatches({
    documentTypeField: 'document_type',
    documentNumberField: 'tax_id',
    verificationDigitField: 'verification_digit',
    nitValue: DIAN_ID_TYPES.NIT,
  })
  verification_digit?: string;

  @IsOptional()
  @IsEmail({}, { message: 'El correo del proveedor no es válido.' })
  @MaxLength(320)
  email?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  phone?: string;

  /** Fiscal address; `municipality_code` (DIVIPOLA) is what the DIAN reads. */
  @IsOptional()
  @ValidateNested()
  @Type(() => SupplierAddressDto)
  address?: SupplierAddressDto;
}

/**
 * Body of `POST /v1/support-documents`: the invoice body plus the inline
 * `supplier` (exactly one of `supplier` and `supplier_id`, checked by the
 * service). `invoice_type` is fixed by the API.
 */
export class V1SupportDocumentDto extends CreateInvoiceDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => V1SupportSupplierDto)
  supplier?: V1SupportSupplierDto;
}
