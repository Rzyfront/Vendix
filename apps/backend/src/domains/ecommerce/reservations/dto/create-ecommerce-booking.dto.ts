import {
  IsInt,
  IsDateString,
  IsString,
  IsOptional,
  Matches,
  IsIn,
  IsEnum,
  ValidateNested,
  ValidateIf,
  Min,
  Max,
} from 'class-validator';
import { Type } from 'class-transformer';
import { booking_service_location_enum } from '@prisma/client';
import { GuestBookingDto } from './guest-booking.dto';

export class CreateEcommerceBookingDto {
  @IsInt()
  product_id: number;

  @IsOptional()
  @IsInt()
  product_variant_id?: number;

  @IsOptional()
  @IsInt()
  station_id?: number;

  @IsOptional()
  @IsInt()
  provider_id?: number;

  @IsDateString({ strict: true }, { message: 'date debe ser una fecha real (AAAA-MM-DD)' })
  date: string;

  /**
   * QUI-1090 (B6): opcional en servicios de uno o más días; el backend usa la
   * hora de llegada del servicio. Obligatoria en el resto (lo valida el servicio).
   */
  @IsOptional()
  @IsString()
  @Matches(/^([01]\d|2[0-3]):([0-5]\d)$/, {
    message: 'start_time debe tener formato HH:mm',
  })
  // Tipo `string`: `ReservationsService.create` la completa antes de usarla.
  start_time: string;

  // QUI-1090 (B6): sin `start_time` el backend calcula el fin.
  @ValidateIf((o: CreateEcommerceBookingDto) => !!o.start_time || o.end_time != null)
  @IsString()
  @Matches(/^([01]\d|2[0-3]):([0-5]\d)$/, {
    message: 'end_time debe tener formato HH:mm',
  })
  end_time: string;

  @IsOptional()
  @IsString()
  notes?: string;

  /** Modo Plan: personas del grupo (adultos / niños) y salida elegida. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(999)
  pax_adults?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(999)
  pax_children?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  departure_id?: number;

  /**
   * Appointment redesign phase 2 — dónde se realiza el servicio.
   * `home` requiere `service_address_id` Y que el producto tenga
   * `is_eligible_for_home_service = true` (el controller valida esto
   * antes de llamar al service). Default `shop` (legacy).
   */
  @IsOptional()
  @IsEnum(booking_service_location_enum)
  service_location_type?: booking_service_location_enum;

  /**
   * FK a `addresses` (del customer). Obligatorio cuando
   * `service_location_type = 'home'`; ignorado cuando `shop`.
   */
  @IsOptional()
  @IsInt()
  service_address_id?: number;

  /** Contact data when the visitor books without a session (switch `allow_guest_booking`). */
  @IsOptional()
  @ValidateNested()
  @Type(() => GuestBookingDto)
  guest?: GuestBookingDto;
}
