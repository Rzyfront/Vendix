import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { COST_CENTER_KINDS, type CostCenterKind } from '../cost-center.shared';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class CreateCostCenterDto {
  /** Código corto de la tienda (ADM, VEN, BOD-1…). Se guarda en mayúsculas. */
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() : value))
  @IsString()
  @MinLength(1)
  @MaxLength(20)
  @Matches(/^[A-Z0-9][A-Z0-9_-]*$/, {
    message: 'El código solo lleva letras, números, guion y guion bajo.',
  })
  code: string;

  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  name: string;

  /** Grupo de gasto de la nómina: 51 administración, 52 ventas, 72 costo. */
  @IsOptional()
  @IsIn(COST_CENTER_KINDS)
  kind?: CostCenterKind;
}

export class UpdateCostCenterDto {
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() : value))
  @IsString()
  @MinLength(1)
  @MaxLength(20)
  @Matches(/^[A-Z0-9][A-Z0-9_-]*$/, {
    message: 'El código solo lleva letras, números, guion y guion bajo.',
  })
  code?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  name?: string;

  @IsOptional()
  @IsIn(COST_CENTER_KINDS)
  kind?: CostCenterKind;

  @IsOptional()
  @Type(() => Boolean)
  @IsBoolean()
  is_active?: boolean;
}

export class QueryCostCentersDto {
  /** `true` incluye los inactivos (la pantalla de administración). */
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean()
  include_inactive?: boolean;
}
