import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, MaxLength, Min } from 'class-validator';
import { PRODUCTION_SITES, type ProductionSite } from '../production-site.util';

/**
 * Inicio de la sesión del día. `plant_id` = planta en la que produce el
 * operador. Sin él:
 * - `site: 'plant'` (pantalla Planta): con 2+ plantas hay que elegirla
 *   (`MFG_PLANT_REQUIRED`); con una sola, esa.
 * - `site: 'kitchen'` u omitido (Producción de cocina, clientes anteriores):
 *   la planta por defecto de la tienda, como siempre.
 */
export class StartProductionSessionDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  plant_id?: number;

  @IsOptional()
  @IsIn(PRODUCTION_SITES)
  site?: ProductionSite;
}

/** Cierre explícito de la sesión de producción del día («Finalizar día»). */
export class CloseProductionSessionDto {
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  closing_notes?: string;
}
