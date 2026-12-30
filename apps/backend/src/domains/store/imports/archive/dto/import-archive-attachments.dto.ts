import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';

export class ImportAttachmentsUploadDto {
  @ApiProperty({ example: 'facturas-2023.zip' })
  @IsString()
  @MaxLength(255)
  file_name!: string;

  @ApiProperty({ description: 'Tamaño del ZIP en bytes' })
  @IsInt()
  @Min(1)
  size_bytes!: number;
}

export class ImportAttachmentsSaveDto {
  @ApiProperty({ description: '`upload_id` del ZIP ya subido' })
  @IsUUID()
  upload_id!: string;
}

const PAGE = 100;

export class QueryImportAttachmentsDto {
  @ApiPropertyOptional({ description: 'Fila del conjunto: solo los documentos de su número' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  row?: number;

  @ApiPropertyOptional({ description: '`true`: solo los documentos sin vincular' })
  @IsOptional()
  // From `obj`: the global pipe already made the text «false» a `true`.
  @Transform(({ obj, key }: { obj: Record<string, unknown>; key: string }) => obj[key] === true || obj[key] === 'true')
  @IsBoolean()
  unlinked?: boolean;

  @ApiPropertyOptional({ description: '`next_cursor` de la página anterior' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  cursor?: number;

  @ApiPropertyOptional({ default: 50, maximum: PAGE })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(PAGE)
  limit?: number = 50;
}
