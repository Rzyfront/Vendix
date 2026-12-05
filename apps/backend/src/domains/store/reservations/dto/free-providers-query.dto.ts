import { IsDateString, Matches } from 'class-validator';

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * QUI-1157 — exact time of a booking about to be made from the calendar
 * (`GET /store/reservations/availability/:productId/free-providers`).
 */
export class FreeProvidersQueryDto {
  @IsDateString()
  date: string;

  @Matches(TIME, { message: 'La hora debe tener formato HH:MM' })
  start_time: string;

  @Matches(TIME, { message: 'La hora debe tener formato HH:MM' })
  end_time: string;
}
