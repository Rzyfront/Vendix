import { Transform } from 'class-transformer';
import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** QUI-1330 (P10) — con pendientes, la nota es obligatoria. */
export class CompleteReconciliationDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(1000)
  note?: string;
}

/** QUI-1330 (P11) — reabrir siempre dice por qué. */
export class ReopenReconciliationDto {
  @Transform(trim)
  @IsString()
  @MinLength(5, { message: 'Escribe por qué la reabres.' })
  @MaxLength(500)
  reason: string;
}
