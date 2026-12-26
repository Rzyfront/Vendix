import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { IsNotAfterDate } from '@common/validators/date-range-order.validator';
import {
  AUTO_CLOSE_MAX_HOURS,
  AUTO_CLOSE_MIN_HOURS,
  RADIUS_MAX_M,
  RADIUS_MIN_M,
} from '../attendance.constants';

/**
 * Ningún DTO de este módulo acepta `store_id`: la tienda sale SIEMPRE del
 * token. La whitelist global rechaza el campo si llega.
 */

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const LOCAL_DATE_TIME = /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/;
const TIME_MESSAGE = 'Escribe la hora como HH:mm.';
const DAY_MESSAGE = 'Escribe la fecha como AAAA-MM-DD.';

/** Los campos son opcionales para responder «sin ubicación» con su código. */
export class PositionDto {
  @IsOptional()
  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude?: number;

  @IsOptional()
  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100_000_000)
  accuracy_m?: number;

  /** `Date.now() - position.timestamp` en el equipo. */
  @IsOptional()
  @IsNumber()
  age_ms?: number;

  @IsOptional()
  @IsDateString()
  client_time?: string;

  @IsOptional()
  @IsBoolean()
  is_mock?: boolean;
}

export class PlaceDto {
  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude: number;

  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude: number;

  @IsInt()
  @Min(RADIUS_MIN_M)
  @Max(RADIUS_MAX_M)
  radius_m: number;
}

export class TestLocationDto extends PositionDto {
  /** Punto sin guardar; si falta se prueba el guardado. */
  @IsOptional()
  @ValidateNested()
  @Type(() => PlaceDto)
  place?: PlaceDto;
}

export class AcceptConsentDto {
  @IsString()
  @MaxLength(20)
  version: string;
}

export class DayScheduleDto {
  @IsInt()
  @Min(1)
  @Max(7)
  weekday: number;

  @IsBoolean()
  works: boolean;

  @Matches(TIME, { message: TIME_MESSAGE })
  start: string;

  @IsInt()
  @Min(0)
  @Max(720)
  tolerance_minutes: number;

  @Matches(TIME, { message: TIME_MESSAGE })
  mark_from: string;

  @Matches(TIME, { message: TIME_MESSAGE })
  mark_until: string;
}

export class SaveAttendanceSettingsDto {
  @IsBoolean()
  enabled: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  place_label?: string | null;

  @IsOptional()
  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude?: number | null;

  @IsOptional()
  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude?: number | null;

  @IsInt()
  @Min(RADIUS_MIN_M)
  @Max(RADIUS_MAX_M)
  radius_m: number;

  @Matches(TIME, { message: TIME_MESSAGE })
  renewal_time: string;

  @IsInt()
  @Min(AUTO_CLOSE_MIN_HOURS)
  @Max(AUTO_CLOSE_MAX_HOURS)
  auto_close_hours: number;

  @IsArray()
  @ArrayMinSize(7)
  @ArrayMaxSize(7)
  @ValidateNested({ each: true })
  @Type(() => DayScheduleDto)
  schedule: DayScheduleDto[];

  @IsArray()
  @ArrayMaxSize(100)
  @IsInt({ each: true })
  role_ids: number[];

  @IsArray()
  @ArrayMaxSize(1_000)
  @IsInt({ each: true })
  user_ids: number[];
}

export class CreateExclusionDto {
  @IsInt()
  @Min(1)
  user_id: number;

  @IsOptional()
  @Matches(DAY, { message: DAY_MESSAGE })
  @IsDateString()
  @IsNotAfterDate('ends_on')
  starts_on?: string | null;

  @IsOptional()
  @Matches(DAY, { message: DAY_MESSAGE })
  @IsDateString()
  ends_on?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string | null;
}

export class CorrectAttendanceDto {
  @IsInt()
  @Min(1)
  user_id: number;

  @Matches(DAY, { message: DAY_MESSAGE })
  @IsDateString()
  work_date: string;

  /** Hora local de la tienda. */
  @IsOptional()
  @Matches(LOCAL_DATE_TIME, { message: 'Escribe la entrada con fecha y hora.' })
  @IsDateString()
  check_in?: string;

  @IsOptional()
  @Matches(LOCAL_DATE_TIME, { message: 'Escribe la salida con fecha y hora.' })
  @IsDateString()
  check_out?: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(300)
  reason: string;
}

export const ATTENDANCE_FILTERS = [
  'on_time',
  'late',
  'absent',
  'pending',
  'unscored',
  'open',
  'automatic',
  'corrected',
] as const;
export type AttendanceFilter = (typeof ATTENDANCE_FILTERS)[number];

/** Con solo un extremo, el rango queda abierto por el otro. */
export class MyAttendanceQueryDto {
  @IsOptional()
  @Matches(DAY, { message: DAY_MESSAGE })
  @IsDateString()
  @IsNotAfterDate('date_to')
  date_from?: string;

  @IsOptional()
  @Matches(DAY, { message: DAY_MESSAGE })
  @IsDateString()
  date_to?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;
}

export class AttendanceReportQueryDto extends MyAttendanceQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  user_id?: number;

  @IsOptional()
  @IsIn(ATTENDANCE_FILTERS)
  status?: AttendanceFilter;
}
