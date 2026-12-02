import { IsInt, IsOptional, Min } from 'class-validator';
import { Type } from 'class-transformer';

/**
 * QUI-1090 (B7): al iniciar una reserva libre se puede asignar o cambiar el
 * prestador que la atiende. Sin cuerpo, iniciar funciona como siempre.
 */
export class StartBookingDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  provider_id?: number;
}
