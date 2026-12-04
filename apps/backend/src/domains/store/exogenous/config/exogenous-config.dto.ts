import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';

/** FF1 (RF1.1): movimientos que puede tomar una regla. */
export const EXOGENOUS_MOVEMENTS = [
  'DEBIT',
  'CREDIT',
  'BALANCE_AT_CUTOFF',
  'NET_DEBIT_CREDIT',
  'NET_CREDIT_DEBIT',
] as const;
export type ExogenousMovement = (typeof EXOGENOUS_MOVEMENTS)[number];

/** FF1 (RF1.1): la cuenta se compara exacta o como prefijo. */
export const EXOGENOUS_MATCH_TYPES = ['EXACT', 'PREFIX'] as const;
export type ExogenousMatchType = (typeof EXOGENOUS_MATCH_TYPES)[number];

/** FF1 (RF1.2 · DT-51): contabilidad por defecto; nómina como alternativa. */
export const EXOGENOUS_DATA_SOURCES = ['ACCOUNTING', 'PAYROLL'] as const;
export type ExogenousDataSource = (typeof EXOGENOUS_DATA_SOURCES)[number];

export class ExogenousRuleDto {
  @IsString()
  @MaxLength(40)
  column_code!: string;

  @IsOptional()
  @IsIn(EXOGENOUS_DATA_SOURCES)
  source?: ExogenousDataSource;

  /** Código PUC exacto o prefijo (solo dígitos). Requerido con fuente contable. */
  @IsOptional()
  @Matches(/^\d{1,20}$/, {
    message: 'La cuenta debe ser un código contable de solo dígitos.',
  })
  account_pattern?: string;

  @IsOptional()
  @IsIn(EXOGENOUS_MATCH_TYPES)
  match_type?: ExogenousMatchType;

  @IsOptional()
  @IsBoolean()
  exclude?: boolean;

  @IsOptional()
  @IsIn(EXOGENOUS_MOVEMENTS)
  movement?: ExogenousMovement;

  /** Campo de la fuente alternativa (p. ej. nómina). */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  source_field?: string;
}

/** Reemplaza las reglas de un concepto de la copia de la empresa. */
export class UpdateConceptRulesDto {
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => ExogenousRuleDto)
  rules!: ExogenousRuleDto[];
}

/**
 * EXO-T0: cómo se mide el tope de cuantías menores. `total_tercero` (por
 * defecto) suma todo lo del tercero en el formato; `por_columna` compara cada
 * valor por separado.
 */
export const EXOGENOUS_MINOR_AMOUNT_BASES = ['total_tercero', 'por_columna'] as const;
export type ExogenousMinorAmountBasis = (typeof EXOGENOUS_MINOR_AMOUNT_BASES)[number];
export const DEFAULT_MINOR_AMOUNT_BASIS: ExogenousMinorAmountBasis = 'total_tercero';

export class UpdateMinorAmountBasisDto {
  @IsIn(EXOGENOUS_MINOR_AMOUNT_BASES, {
    message: 'El tope de cuantías menores se mide sobre el total del tercero o por columna.',
  })
  minor_amount_basis!: ExogenousMinorAmountBasis;
}
