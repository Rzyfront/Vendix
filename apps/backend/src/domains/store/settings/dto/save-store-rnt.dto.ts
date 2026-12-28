import { ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength } from 'class-validator';

/** QUI-1441 — RNT desde la información legal; vacío lo quita. */
export class SaveStoreRntDto {
  @ApiProperty({ example: '12345', description: 'Registro Nacional de Turismo (RNT); vacío lo quita.' })
  @IsString()
  @MaxLength(20)
  rnt_number: string;
}
