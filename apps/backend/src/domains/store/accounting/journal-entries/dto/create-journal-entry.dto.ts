import {
  IsString,
  IsNumber,
  IsOptional,
  IsArray,
  IsDateString,
  IsEnum,
  IsIn,
  IsInt,
  MaxLength,
  ValidateNested,
  ArrayMinSize,
} from 'class-validator';
import { Type } from 'class-transformer';
import { SOURCE_DOCUMENT_TYPES } from '../../source-documents/source-document-registry';

/** Tipos que se aceptan al crear; `opening` y `closing` se guardan con `MANUAL_ENTRY_MARKS`. */
export enum EntryTypeEnum {
  MANUAL = 'manual',
  ADJUSTMENT = 'adjustment',
  OPENING = 'opening',
  CLOSING = 'closing',
  AUTO_INVOICE = 'auto_invoice',
  AUTO_PAYMENT = 'auto_payment',
  AUTO_EXPENSE = 'auto_expense',
  AUTO_PAYROLL = 'auto_payroll',
}

export class CreateEntryLineDto {
  @IsNumber()
  @Type(() => Number)
  account_id: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @IsNumber()
  @Type(() => Number)
  debit_amount: number;

  @IsNumber()
  @Type(() => Number)
  credit_amount: number;

  /** FV6 fix1 (P-FV6.2 = A): centro de costo opcional de la línea. */
  @IsOptional()
  @IsNumber()
  @Type(() => Number)
  cost_center_id?: number | null;
}

export class CreateJournalEntryDto {
  @IsOptional()
  @IsEnum(EntryTypeEnum)
  entry_type?: EntryTypeEnum = EntryTypeEnum.MANUAL;

  @IsNumber()
  @Type(() => Number)
  fiscal_period_id: number;

  @IsDateString()
  entry_date: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  /**
   * FT1 · RT1.5 (DT-46): documento origen elegido de la lista de documentos
   * existentes (`GET …/journal-entries/source-documents`). Nunca texto libre:
   * el servicio valida que exista y sea de la tienda o la organización.
   */
  @IsOptional()
  @IsIn(Object.keys(SOURCE_DOCUMENT_TYPES))
  source_document_type?: string;

  @IsOptional()
  @IsInt()
  @Type(() => Number)
  source_document_id?: number;

  /** @deprecated Usa source_document_type/source_document_id. */
  @IsOptional()
  @IsString()
  @MaxLength(50)
  source_type?: string;

  @IsOptional()
  @IsNumber()
  @Type(() => Number)
  source_id?: number;

  /**
   * Only the organization panel picks it: a store of the organization, or
   * `null` for «Sin establecimiento (organización)» (F9-R4). From a store,
   * the store of the context always wins.
   */
  @IsOptional()
  @IsNumber()
  @Type(() => Number)
  store_id?: number | null;

  @IsArray()
  @ValidateNested({ each: true })
  @ArrayMinSize(2)
  @Type(() => CreateEntryLineDto)
  lines: CreateEntryLineDto[];
}
