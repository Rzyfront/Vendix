import { IsDateString, IsInt, IsOptional, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';

/** Cotización pública de un plan: el cliente nunca manda precio. */
export class PlanQuoteDto {
  /** Fecha de salida `YYYY-MM-DD`; con `departure_id` debe ser la fecha del evento. */
  @IsOptional()
  @IsDateString({}, { message: 'La fecha debe tener formato YYYY-MM-DD' })
  date?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'El evento no es válido' })
  @Min(1)
  departure_id?: number;

  /** Variante elegida: su precio manda sobre el del producto (como en la ficha). */
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'La variante no es válida' })
  @Min(1)
  product_variant_id?: number;

  @Type(() => Number)
  @IsInt({ message: 'Los adultos deben ser un número entero' })
  @Min(0, { message: 'Los adultos no pueden ser negativos' })
  @Max(999)
  pax_adults: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'Los niños deben ser un número entero' })
  @Min(0, { message: 'Los niños no pueden ser negativos' })
  @Max(999)
  pax_children?: number;
}
