import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, MaxLength, Min } from 'class-validator';

/**
 * Inicio de la sesión del día. `plant_id` = planta en la que produce el
 * operador; sin él, la planta por defecto de la tienda.
 */
export class StartProductionSessionDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  plant_id?: number;
}

/** Cierre explícito de la sesión de producción del día («Finalizar día»). */
export class CloseProductionSessionDto {
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  closing_notes?: string;
}
