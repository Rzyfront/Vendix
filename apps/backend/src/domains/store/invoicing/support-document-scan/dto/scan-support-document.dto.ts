import { IsOptional, IsString, MaxLength } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { MAX_SUPPORT_DOCUMENT_SCAN_TEXT_LENGTH } from '../support-document-scan.types';

/** Multipart de la lectura con IA: `files` y/o el texto pegado. */
export class ScanSupportDocumentDto {
  @ApiPropertyOptional({
    description: 'Texto de la cuenta de cobro o cotización pegado por la persona',
    maxLength: MAX_SUPPORT_DOCUMENT_SCAN_TEXT_LENGTH,
  })
  @IsOptional()
  @IsString()
  @MaxLength(MAX_SUPPORT_DOCUMENT_SCAN_TEXT_LENGTH, {
    message: `El texto no puede superar ${MAX_SUPPORT_DOCUMENT_SCAN_TEXT_LENGTH} caracteres.`,
  })
  text?: string;
}
