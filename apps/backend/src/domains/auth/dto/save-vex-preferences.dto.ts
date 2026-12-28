import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsIn, ValidateIf } from 'class-validator';
import {
  VEX_AVATAR_SIZES,
  VEX_VOICE_NOTICES,
  type VexPreferences,
} from '../utils/vex-preferences.util';

/** Un campo ausente no cambia. */
const WhenSent = () => ValidateIf((_, value) => value !== undefined);

/** QUI-1446 · Cuerpo de `PATCH /auth/vex-preferences`: solo lo que cambia. */
export class SaveVexPreferencesDto implements Partial<VexPreferences> {
  @ApiPropertyOptional({ enum: VEX_AVATAR_SIZES })
  @WhenSent()
  @IsIn(VEX_AVATAR_SIZES)
  size_desktop?: VexPreferences['size_desktop'];

  @ApiPropertyOptional({ enum: VEX_AVATAR_SIZES })
  @WhenSent()
  @IsIn(VEX_AVATAR_SIZES)
  size_mobile?: VexPreferences['size_mobile'];

  @ApiPropertyOptional({ enum: VEX_VOICE_NOTICES })
  @WhenSent()
  @IsIn(VEX_VOICE_NOTICES)
  voice_notice?: VexPreferences['voice_notice'];

  @ApiPropertyOptional()
  @WhenSent()
  @IsBoolean()
  voice_discreet?: boolean;
}
