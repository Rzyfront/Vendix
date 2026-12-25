import { IsOptional, IsString, MaxLength } from 'class-validator';
import { PickType } from '@nestjs/mapped-types';
import { CreateUvtValueDto } from '../../../store/withholding-tax/dto/create-uvt-value.dto';

/** Mismas reglas de año y valor que la UVT de una organización. */
export class CreateOfficialUvtDto extends CreateUvtValueDto {
  /** Resolución de la DIAN que fija el valor. */
  @IsOptional()
  @IsString()
  @MaxLength(255)
  source_ref?: string;
}

export class UpdateOfficialUvtDto extends PickType(CreateOfficialUvtDto, [
  'value_cop',
  'source_ref',
] as const) {}
