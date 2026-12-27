import {
  IsDateString,
  IsInt,
  IsNotEmpty,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { RANGE_BOUND } from '../../resolutions/dto/create-resolution.dto';
import {
  SUPPORT_TEST_SET_MAX_PER_KIND,
  type SupportTestSetComposition,
} from '../test-set/support-test-set.composition';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** Cantidades del set, tal como las muestra el portal de la DIAN. */
export class SupportTestSetCompositionDto implements SupportTestSetComposition {
  @IsInt()
  @Min(1)
  @Max(SUPPORT_TEST_SET_MAX_PER_KIND)
  @Type(() => Number)
  support_documents: number;

  @IsInt()
  @Min(0)
  @Max(SUPPORT_TEST_SET_MAX_PER_KIND)
  @Type(() => Number)
  adjustment_notes: number;

  @IsInt()
  @Min(1)
  @Max(SUPPORT_TEST_SET_MAX_PER_KIND)
  @Type(() => Number)
  min_support_documents: number;

  @IsInt()
  @Min(0)
  @Max(SUPPORT_TEST_SET_MAX_PER_KIND)
  @Type(() => Number)
  min_adjustment_notes: number;
}

export class RunSupportTestSetDto extends SupportTestSetCompositionDto {
  @IsInt()
  @Min(1)
  @Type(() => Number)
  resolution_id: number;
}

/** Numeración de pruebas del portal. Sin clave técnica: este documento no la usa. */
export class CreateSupportTestNumberingDto {
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  resolution_number: string;

  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim().toUpperCase() : value,
  )
  @IsString()
  @Matches(/^[A-Z0-9]{1,10}$/, {
    message: 'El prefijo lleva solo letras y números, hasta 10.',
  })
  prefix: string;

  @IsInt()
  @Min(1)
  @Max(RANGE_BOUND)
  @Type(() => Number)
  range_from: number;

  @IsInt()
  @Min(1)
  @Max(RANGE_BOUND)
  @Type(() => Number)
  range_to: number;

  @IsDateString()
  valid_from: string;

  @IsDateString()
  valid_to: string;
}
