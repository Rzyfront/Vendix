import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

const trimmed = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/** Always in the body: an address is written whole in the log of nginx. */
export class ImportPersonPreviewDto {
  @ApiProperty({ description: 'Documento completo de la persona' })
  @Transform(trimmed)
  @IsString()
  @MaxLength(64)
  document!: string;

  @ApiPropertyOptional({ description: 'Nombres de la persona, confirmados: los encontrados con su documento y los de filas en duda', type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(40)
  @IsString({ each: true })
  @MaxLength(255, { each: true })
  names?: string[];

  @ApiPropertyOptional({ description: 'Conjuntos cuyas filas con ese documento y sin ningún nombre son de la persona, confirmado (`unnamed` de la vista previa)', type: [Number] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Max(2_147_483_647, { each: true })
  sets?: number[];

  @ApiPropertyOptional({ description: '`next` de la respuesta anterior' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(2_147_483_647)
  after?: number;
}

/** `names`: also the rows without a document with exactly one of those names. */
export class ImportPersonEraseDto extends ImportPersonPreviewDto {
  @ApiProperty({ description: 'Escribir ELIMINAR' })
  @IsString()
  @MaxLength(32)
  typed_confirmation!: string;
}

export class ImportArchiveSetDeleteDto {
  @ApiProperty({ description: 'Escribir ELIMINAR' })
  @IsString()
  @MaxLength(32)
  typed_confirmation!: string;

  @ApiPropertyOptional({ description: 'Eliminar también el archivo original de donde salieron' })
  @IsOptional()
  @IsBoolean()
  with_original?: boolean;
}
