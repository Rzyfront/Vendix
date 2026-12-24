import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsNotEmpty, IsOptional, IsString, Max, Min } from 'class-validator';
import {
  BulkFileHashField,
  BulkFileNameField,
} from '../../bulk-uploads/dto/bulk-upload-log.dto';

export class BulkImageSkuResultDto {
  sku: string;
  status: 'success' | 'error' | 'skipped';
  message: string;
  images_uploaded: number;
  product_id?: number;
}

export class BulkImageUploadResultDto {
  success: boolean;
  total_skus_processed: number;
  successful: number;
  failed: number;
  skipped: number;
  results: BulkImageSkuResultDto[];
  /** Carpetas SKU del ZIP completo. */
  total_skus: number;
  /** Desde dónde sigue la próxima parte; `null` = terminó. */
  next_offset: number | null;
  /** Esta parte ya estaba cargada: se devuelve su resultado, sin repetirla. */
  already_processed?: boolean;
}

/**
 * Body de `POST store/products/bulk-images/upload-session`. `file_name` y
 * `file_hash` vienen del analyze para el registro de cargas (QUI-1004).
 */
export class BulkImageUploadSessionDto {
  @IsString()
  @IsNotEmpty()
  session_id: string;

  @BulkFileNameField()
  file_name?: string;

  @BulkFileHashField()
  file_hash?: string;

  @ApiPropertyOptional({
    description: 'Primera carpeta SKU de esta parte. Sin `limit` se procesa todo el ZIP.',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number;

  @ApiPropertyOptional({ description: 'Carpetas SKU por parte (máximo 50)' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;
}

/** Campos opcionales que acompañan al ZIP en `analyze`. */
export class BulkImageAnalyzeDto {
  @BulkFileHashField()
  source_hash?: string;
}
