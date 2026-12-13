import { Transform, Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, MaxLength, Min, ValidateIf } from 'class-validator';
import { PRINT_IMAGE_ALT_MAX_LENGTH } from '../lib/print-image';

const trimText = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/** QUI-1200 (S4) — `GET store/templates/print/images`. */
export class ListPrintImagesQueryDto {
  @IsOptional()
  @Transform(trimText)
  @IsString()
  @MaxLength(PRINT_IMAGE_ALT_MAX_LENGTH)
  search?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(60)
  limit?: number;
}

/** QUI-1200 (S4) — `PATCH store/templates/print/images/:id`. Empty text clears it. */
export class UpdatePrintImageDto {
  @ValidateIf((_, value) => value !== null)
  @Transform(trimText)
  @IsString()
  @MaxLength(PRINT_IMAGE_ALT_MAX_LENGTH, {
    message: `El texto alternativo admite máximo ${PRINT_IMAGE_ALT_MAX_LENGTH} caracteres.`,
  })
  alt: string | null;
}
