import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';
import { MAX_PER_WEEK, MESSAGE_CHANNELS, type MessageChannel } from '../notices/notice-rules';
import { Raw } from './loyalty-admin.dto';

/** Lo ausente no cambia; `null` quita el medio, la plantilla o el recordatorio. */
export class UpdateLoyaltyNoticeSettingsDto {
  @Raw('channel')
  @IsOptional()
  @IsIn(MESSAGE_CHANNELS)
  channel?: MessageChannel | null;

  @Raw('template_id')
  @IsOptional()
  @IsInt()
  template_id?: number | null;

  /** La tienda puede bajar el tope de ley, no subirlo. */
  @Raw('per_week')
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_PER_WEEK)
  per_week?: number;

  @Raw('away_days')
  @IsOptional()
  @IsInt()
  @Min(7)
  @Max(365)
  away_days?: number | null;
}
