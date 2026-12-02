import { IsInt, Min, ValidateIf } from 'class-validator';
import { Type } from 'class-transformer';

/**
 * QUI-1090 (S6): asigna, cambia o quita (`null`) el prestador de una reserva
 * libre ya creada, sin reagendarla ni avisar al cliente.
 */
export class AssignBookingProviderDto {
  @ValidateIf((_, value) => value !== null)
  @Type(() => Number)
  @IsInt()
  @Min(1)
  provider_id!: number | null;
}
