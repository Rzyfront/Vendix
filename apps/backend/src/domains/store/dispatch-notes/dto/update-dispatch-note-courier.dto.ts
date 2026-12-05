import { Transform } from 'class-transformer';
import { IsOptional, IsString, MaxLength } from 'class-validator';

/**
 * QUI-1023 — corrige el domiciliario (`courier_name`) de una remisión ya
 * entregada. Se recorta antes de validar; vacío o `null` borra el nombre.
 */
export class UpdateDispatchNoteCourierDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsOptional()
  @IsString()
  @MaxLength(255)
  courier_name?: string | null;
}
