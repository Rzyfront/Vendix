import { IsInt, IsOptional, Matches, Max, Min, NotEquals } from 'class-validator';

import { FORBIDDEN_TEST_PREFIXES } from '../payroll-test-set.types';

/** Letters only: the DIAN joins prefix and consecutive without a separator. */
const TEST_PREFIX = /^[A-Z]{1,6}$/;
const PREFIX_MESSAGE =
  'El prefijo de pruebas debe tener entre 1 y 6 letras mayúsculas';

/** What the DIAN portal shows this company, plus its test numbering. */
export class RunPayrollTestSetDto {
  @IsInt({ message: 'Escribe cuántas nóminas pide el portal de la DIAN' })
  @Min(1, { message: 'El set necesita al menos una nómina' })
  @Max(100, { message: 'El set admite hasta 100 nóminas' })
  required_payrolls!: number;

  @IsInt({ message: 'Escribe cuántas notas de ajuste pide el portal de la DIAN' })
  @Min(0, { message: 'La cantidad de notas de ajuste no puede ser negativa' })
  @Max(100, { message: 'El set admite hasta 100 notas de ajuste' })
  required_adjustments!: number;

  @Matches(TEST_PREFIX, { message: PREFIX_MESSAGE })
  @NotEquals(FORBIDDEN_TEST_PREFIXES[0], { message: 'Ese prefijo es el de la nómina real' })
  @NotEquals(FORBIDDEN_TEST_PREFIXES[1], { message: 'Ese prefijo es el de la nómina real' })
  @NotEquals(FORBIDDEN_TEST_PREFIXES[2], { message: 'Ese prefijo es el de la nómina real' })
  payroll_prefix!: string;

  @Matches(TEST_PREFIX, { message: PREFIX_MESSAGE })
  @NotEquals(FORBIDDEN_TEST_PREFIXES[0], { message: 'Ese prefijo es el de la nómina real' })
  @NotEquals(FORBIDDEN_TEST_PREFIXES[1], { message: 'Ese prefijo es el de la nómina real' })
  @NotEquals(FORBIDDEN_TEST_PREFIXES[2], { message: 'Ese prefijo es el de la nómina real' })
  adjustment_prefix!: string;

  /** First test number; ignored when a higher one was already used. */
  @IsOptional()
  @IsInt({ message: 'El número inicial debe ser un número entero' })
  @Min(1, { message: 'El número inicial debe ser mayor que cero' })
  @Max(90_000_000, { message: 'El número inicial es demasiado alto' })
  start_number?: number;
}
