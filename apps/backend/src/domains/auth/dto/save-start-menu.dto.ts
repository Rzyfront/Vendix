import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsString,
  Matches,
  MaxLength,
  ValidateIf,
} from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';
import {
  START_MENU_MAX_FAVORITES,
  START_MENU_ROUTE_MAX_LENGTH,
  START_MENU_ROUTE_PATTERN,
  type StartMenuPreference,
} from '../utils/start-menu.util';

/**
 * DTO de `PUT /auth/settings/start-menu` (QUI-1395). Viaja completo: lo que se
 * guarda es exactamente lo que se recibe.
 */
export class SaveStartMenuDto implements StartMenuPreference {
  @ApiProperty({
    description: 'Pantalla con la que abre el panel; `null` = la de siempre',
    nullable: true,
    example: '/admin/pos',
  })
  @ValidateIf((dto: SaveStartMenuDto) => dto.home !== null)
  @IsString()
  @MaxLength(START_MENU_ROUTE_MAX_LENGTH)
  @Matches(START_MENU_ROUTE_PATTERN)
  home: string | null;

  @ApiProperty({ description: 'Pantallas favoritas, en orden', type: [String] })
  @IsArray()
  @ArrayMaxSize(START_MENU_MAX_FAVORITES)
  @ArrayUnique()
  @IsString({ each: true })
  @MaxLength(START_MENU_ROUTE_MAX_LENGTH, { each: true })
  @Matches(START_MENU_ROUTE_PATTERN, { each: true })
  favorites: string[];
}
