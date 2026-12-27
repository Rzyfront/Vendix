import { IsIn, IsNotEmpty, IsString, MaxLength } from 'class-validator';
import {
  FISCAL_DOCUMENT_TYPES,
  type FiscalDocumentType,
} from '../../fiscal-document-requirements';

/** QUI-1431 · Prefijo de una serie de notas que la persona está escribiendo. */
export class CheckNotePrefixQueryDto {
  @IsIn(FISCAL_DOCUMENT_TYPES)
  document_type!: FiscalDocumentType;

  @IsString()
  @IsNotEmpty()
  @MaxLength(10)
  prefix!: string;
}
