import { IsOptional, IsString, MaxLength } from 'class-validator';

/** Cierre explícito de la sesión de producción del día («Finalizar día»). */
export class CloseProductionSessionDto {
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  closing_notes?: string;
}
