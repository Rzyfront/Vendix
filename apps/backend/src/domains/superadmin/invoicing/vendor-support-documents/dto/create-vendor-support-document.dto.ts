import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsDateString,
  IsEmail,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

/**
 * Tabla 16.2.1 del anexo del documento soporte. Un residente solo se identifica
 * con NIT; los demás son de no residentes. La cédula ('13') y el PPT ('48') no
 * están: la DIAN los rechaza (DSAJ25a, DSAJ25b).
 */
export const VENDOR_DOCUMENT_TYPES = [
  '31', // NIT
  '22', // Cédula de extranjería
  '21', // Tarjeta de extranjería
  '41', // Pasaporte
  '42', // Documento de identificación extranjero
  '47', // PEP
  '50', // NIT de otro país
] as const;

export const VENDOR_VAT_RATES = [0, 5, 19] as const;

export const VENDOR_PAYMENT_MEANS = [
  '1',
  '10',
  '20',
  '30',
  '42',
  '45',
  '47',
  '48',
  '49',
  'ZZZ',
] as const;

export class VendorSupportDocumentItemDto {
  @IsString()
  @MinLength(1)
  @MaxLength(500)
  description: string;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0.0001)
  @Max(99_999_999)
  quantity: number;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(999_999_999_999)
  unit_price: number;
}

/** Los totales no se reciben: el servidor los calcula desde los ítems. */
export class CreateVendorSupportDocumentDto {
  @IsIn(VENDOR_DOCUMENT_TYPES)
  vendor_document_type: string;

  /** Solo números: la DIAN calcula el CUDS con el documento sin separadores. */
  @IsString()
  @MinLength(1)
  @MaxLength(20)
  vendor_nit: string;

  @IsOptional()
  @Matches(/^\d$/)
  vendor_nit_dv?: string;

  @IsString()
  @MinLength(1)
  @MaxLength(255)
  vendor_name: string;

  /** '1' jurídica · '2' natural. */
  @IsIn(['1', '2'])
  vendor_person_type: string;

  @Matches(/^[A-Z]{2}$/)
  vendor_country_code: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  vendor_department_name?: string;

  /** Código DANE; obligatorio si el proveedor está en Colombia. */
  @IsOptional()
  @Matches(/^\d{5}$/)
  vendor_city_code?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  vendor_city_name?: string;

  @IsString()
  @MinLength(1)
  @MaxLength(255)
  vendor_address: string;

  @IsOptional()
  @IsString()
  @MaxLength(10)
  vendor_postal_code?: string;

  @IsOptional()
  @IsEmail()
  @MaxLength(255)
  vendor_email?: string;

  @IsString()
  @MinLength(1)
  @MaxLength(100)
  invoice_number: string;

  @IsDateString()
  issue_date: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => VendorSupportDocumentItemDto)
  items: VendorSupportDocumentItemDto[];

  @Type(() => Number)
  @IsIn(VENDOR_VAT_RATES)
  tax_rate: number;

  /** Conceptos de retención de la plataforma que se le practican. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @Type(() => Number)
  @IsInt({ each: true })
  withholding_concept_ids?: number[];

  /** '1' contado · '2' crédito. */
  @IsIn(['1', '2'])
  payment_form: string;

  @IsIn(VENDOR_PAYMENT_MEANS)
  payment_means_code: string;

  @IsOptional()
  @IsDateString()
  due_date?: string;

  @IsString()
  @MinLength(1)
  @MaxLength(20)
  account_code: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;
}
