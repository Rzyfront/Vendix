import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsOptional } from 'class-validator';

export class ImportFromArchiveDto {
  @ApiPropertyOptional({ description: 'Importarlo otra vez, aunque ya se haya cargado antes' })
  @IsOptional()
  @IsBoolean()
  again?: boolean;
}
