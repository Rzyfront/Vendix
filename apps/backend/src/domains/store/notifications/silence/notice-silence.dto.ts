import {
  ArrayMaxSize,
  ArrayNotEmpty,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  Matches,
  Max,
  Min,
  ValidateIf,
} from 'class-validator';
import { PauseLength, QUIET_CLOCK_PATTERN, QuietSchedule, QuietScope } from './notice-silence.util';

const CLOCK_MESSAGE = 'Usa una hora como 21:00';

/** Viaja completo: lo que se guarda es exactamente lo que se recibe. */
export class SaveQuietScheduleDto implements QuietSchedule {
  @IsBoolean()
  enabled: boolean;

  @IsArray()
  @ArrayNotEmpty({ message: 'Elige al menos un día' })
  @ArrayMaxSize(7)
  @ArrayUnique()
  @IsInt({ each: true })
  @Min(0, { each: true })
  @Max(6, { each: true })
  days: number[];

  @Matches(QUIET_CLOCK_PATTERN, { message: CLOCK_MESSAGE })
  start: string;

  @Matches(QUIET_CLOCK_PATTERN, { message: CLOCK_MESSAGE })
  end: string;

  @IsIn(['all', 'whatsapp'])
  applies_to: QuietScope;
}

export class PauseNoticesDto {
  /** `null` = reanudar. */
  @ValidateIf((dto: PauseNoticesDto) => dto.length !== null)
  @IsIn(['hour', 'tomorrow'])
  length: PauseLength | null;
}
