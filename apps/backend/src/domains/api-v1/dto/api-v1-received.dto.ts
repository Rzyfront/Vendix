import { Type } from 'class-transformer';
import {
  IsBase64,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/**
 * Body of `POST /v1/received-invoices` when the partner sends the supplier's
 * document as it arrived (UBL `Invoice`, `CreditNote`, `DebitNote` or the
 * DIAN `AttachedDocument`). Exactly one of `xml` / `xml_base64`; the
 * structured (already parsed) alternative is `ManualReceivedDocumentDto`.
 */
export class V1ReceivedXmlDto {
  /** The XML as text. */
  @IsOptional()
  @IsString()
  @Length(1, 10 * 1024 * 1024)
  xml?: string;

  /** The XML file in base64 (for partners that keep the original bytes). */
  @IsOptional()
  @IsString()
  @IsBase64()
  @MaxLength(14 * 1024 * 1024)
  xml_base64?: string;

  /** Original file name, kept as evidence. Default `documento.xml`. */
  @IsOptional()
  @IsString()
  @Length(1, 200)
  @Matches(/^[^/\\\0]+$/, { message: 'file_name no puede contener rutas.' })
  file_name?: string;
}

/** Query of `GET /v1/received-invoices`. */
export class V1ReceivedQueryDto {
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

  /** Reception status (`processing_status` of the reception inbox). */
  @IsOptional()
  @IsIn(['processing', 'ready', 'pending_ocr', 'duplicate', 'error'])
  reception_status?: string;

  /** Review by the store: `pending` or `reviewed`. */
  @IsOptional()
  @IsIn(['pending', 'reviewed'])
  review_status?: string;

  /** Number, supplier name or supplier NIT (contains). */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;
}
