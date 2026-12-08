import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export class StationRateWindowDto {
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(6)
  weekday: number;

  @IsString()
  @Matches(HHMM)
  start_time: string;

  @IsString()
  @Matches(HHMM)
  end_time: string;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(9_999_999_999.99) // Decimal(12, 2)
  block_price: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  block_order?: number;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;
}

export class SetStationRateWindowsDto {
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => StationRateWindowDto)
  windows: StationRateWindowDto[];
}

export class RentalQuoteQueryDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  product_id: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  variant_id?: number;

  /** UTC instant of the start. Optional when `date` + `start_time` (store wall clock) are sent instead. */
  @ValidateIf((o: RentalQuoteQueryDto) => !o.date)
  @IsDateString({}, { message: 'start_at debe ser una fecha y hora válida' })
  start_at?: string;

  /** QUI-1166: start as the store wall clock (YYYY-MM-DD + HH:mm), like the agenda form picks it. */
  @ValidateIf((o: RentalQuoteQueryDto) => !o.start_at)
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'date debe tener el formato YYYY-MM-DD' })
  date?: string;

  @ValidateIf((o: RentalQuoteQueryDto) => !o.start_at)
  @Matches(/^\d{2}:\d{2}/, { message: 'start_time debe tener el formato HH:mm' })
  start_time?: string;

  /**
   * QUI-1193: gross of the sale line that books the station (unit price × quantity). When sent, `charge` is
   * computed on it, the same base the POS sale validates (`assertCartStationCharge`), instead of the slot rate.
   */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'line_amount debe ser un monto válido' })
  @Min(0)
  line_amount?: number;
}
