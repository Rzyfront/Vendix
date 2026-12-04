import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDefined,
  IsIn,
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import {
  CONTRACT_TYPE_MAP,
  DOCUMENT_TYPE_MAP,
  PAYMENT_METHOD_MAP,
  WORKER_TYPE_MAP,
} from '../../store/payroll/providers/dian-payroll/constants/nomina-codes';

/**
 * Body of `POST /v1/payroll-documents`: ONE individual electronic payroll
 * document (DSPNE NominaIndividual) that the partner's software already
 * liquidated. Vendix does not calculate anything: these amounts go into the
 * XML as they are. Every field maps to an element the ERP engine renders
 * (`NominaIndividualBuilder`), nothing else is accepted.
 *
 * Amounts are COP with at most 2 decimals; dates are `YYYY-MM-DD`.
 */

/** DIAN PeriodoNomina code of each public frequency. */
export const PAYROLL_FREQUENCY_CODES = {
  weekly: '1',
  ten_days: '2',
  biweekly: '3',
  semimonthly: '4',
  monthly: '5',
  other: '6',
} as const;
export type V1PayrollFrequency = keyof typeof PAYROLL_FREQUENCY_CODES;

/** Largest value of the DECIMAL(14,2) columns: anything above is a 422, never a 500. */
const MAX_AMOUNT = 999_999_999_999.99;
const MAX_LINES = 50;
const DATE = { strict: true, strictSeparator: true } as const;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const money = { allowNaN: false, allowInfinity: false, maxDecimalPlaces: 2 } as const;

/** Calendar date `YYYY-MM-DD` (no time). */
function DateOnly() {
  return (target: object, key: string) => {
    IsISO8601(DATE)(target, key);
    Matches(DATE_ONLY, { message: `${key} debe ser una fecha YYYY-MM-DD` })(target, key);
  };
}

/** Non-negative COP amount with at most 2 decimals. */
function Amount() {
  return (target: object, key: string) => {
    Type(() => Number)(target, key);
    IsNumber(money)(target, key);
    Min(0)(target, key);
    Max(MAX_AMOUNT)(target, key);
  };
}

/** Percentage 0..100 with at most 2 decimals. */
function Percent() {
  return (target: object, key: string) => {
    Type(() => Number)(target, key);
    IsNumber(money)(target, key);
    Min(0)(target, key);
    Max(100)(target, key);
  };
}

export class V1PayrollPeriodDto {
  /** First day of the settled period. */
  @DateOnly()
  start!: string;

  /** Last day of the settled period. */
  @DateOnly()
  end!: string;

  /** Date the employee was paid (FechaPago). */
  @DateOnly()
  payment_date!: string;

  @IsIn(Object.keys(PAYROLL_FREQUENCY_CODES))
  frequency!: V1PayrollFrequency;
}

export class V1PayrollWorkLocationDto {
  /** DIVIPOLA department code (2 digits), e.g. `11`. */
  @Matches(/^\d{2}$/, { message: 'department debe ser el código DIVIPOLA de 2 dígitos' })
  department!: string;

  /** DIVIPOLA municipality code (5 digits), e.g. `11001`. */
  @Matches(/^\d{5}$/, { message: 'city debe ser el código DIVIPOLA de 5 dígitos' })
  city!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  address!: string;
}

/** The worker (employee or third party) of the document. */
export class V1PayrollEmployeeDto {
  @IsIn(Object.keys(DOCUMENT_TYPE_MAP))
  document_type!: string;

  @Matches(/^[A-Za-z0-9-]{3,20}$/, {
    message: 'document_number debe tener de 3 a 20 letras, dígitos o guiones',
  })
  document_number!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(60)
  first_name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  other_names?: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(60)
  last_name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  second_last_name?: string;

  /** Worker code in the partner's software (CodigoTrabajador). Default: document_number. */
  @IsOptional()
  @IsString()
  @MaxLength(30)
  code?: string;

  @IsOptional()
  @IsIn(Object.keys(WORKER_TYPE_MAP))
  worker_type?: string;

  /** DIAN SubTipoTrabajador: `00` (none) or `01` (pensioner). Default `00`. */
  @IsOptional()
  @IsIn(['00', '01'])
  worker_subtype?: string;

  @IsOptional()
  @Transform(({ obj, key }) => obj[key])
  @IsBoolean()
  high_risk_pension?: boolean;

  @IsOptional()
  @Transform(({ obj, key }) => obj[key])
  @IsBoolean()
  integral_salary?: boolean;

  @IsIn(Object.keys(CONTRACT_TYPE_MAP))
  contract_type!: string;

  /** Monthly contract salary (Sueldo). */
  @Amount()
  salary!: number;

  @DateOnly()
  hire_date!: string;

  @IsOptional()
  @DateOnly()
  termination_date?: string;

  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => V1PayrollWorkLocationDto)
  work_location!: V1PayrollWorkLocationDto;
}

export class V1PayrollPaymentDto {
  @IsIn(Object.keys(PAYMENT_METHOD_MAP))
  method!: string;
}

export class V1PayrollOvertimeDto {
  @Type(() => Number)
  @IsNumber(money)
  @Min(0)
  @Max(744)
  hours!: number;

  @Percent()
  percentage!: number;

  @Amount()
  amount!: number;
}

export class V1PayrollBonusDto {
  @Amount()
  taxable!: number;

  @Amount()
  non_taxable!: number;
}

export class V1PayrollPrimasDto {
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(366)
  quantity!: number;

  @Amount()
  payment!: number;

  @IsOptional()
  @Amount()
  non_taxable_payment?: number;
}

export class V1PayrollCesantiasDto {
  @Amount()
  payment!: number;

  @Percent()
  percentage!: number;

  @Amount()
  interest_payment!: number;
}

class V1PayrollRangeDto {
  @DateOnly()
  start_date!: string;

  @DateOnly()
  end_date!: string;

  /** Days. */
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(366)
  quantity!: number;

  @Amount()
  payment!: number;
}

export class V1PayrollVacationDto extends V1PayrollRangeDto {}

export class V1PayrollDisabilityDto extends V1PayrollRangeDto {
  /** DIAN TipoIncapacidad: 1 common, 2 professional, 3 labour. */
  @Type(() => Number)
  @IsIn([1, 2, 3])
  type!: number;
}

export class V1PayrollLicenseDto extends V1PayrollRangeDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(30)
  type!: string;
}

/** Devengados: what the employee earned in the period. */
export class V1PayrollEarningsDto {
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(31)
  worked_days!: number;

  /** Salary of the worked days (SueldoTrabajado). */
  @Amount()
  base_salary!: number;

  @IsOptional()
  @Amount()
  transport_subsidy?: number;

  @IsOptional()
  @Amount()
  travel_allowance_taxable?: number;

  @IsOptional()
  @Amount()
  travel_allowance_non_taxable?: number;

  @IsOptional()
  @Amount()
  commissions?: number;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_LINES)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => V1PayrollOvertimeDto)
  overtime?: V1PayrollOvertimeDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_LINES)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => V1PayrollBonusDto)
  bonuses?: V1PayrollBonusDto[];

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => V1PayrollPrimasDto)
  primas?: V1PayrollPrimasDto;

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => V1PayrollCesantiasDto)
  cesantias?: V1PayrollCesantiasDto;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_LINES)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => V1PayrollVacationDto)
  vacations?: V1PayrollVacationDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_LINES)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => V1PayrollDisabilityDto)
  disabilities?: V1PayrollDisabilityDto[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_LINES)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => V1PayrollLicenseDto)
  licenses?: V1PayrollLicenseDto[];
}

export class V1PayrollOtherDeductionDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  description!: string;

  @Amount()
  amount!: number;
}

/** Deducciones: what was withheld from the employee. */
export class V1PayrollDeductionsDto {
  @Percent()
  health_pct!: number;

  @Amount()
  health_amount!: number;

  @Percent()
  pension_pct!: number;

  @Amount()
  pension_amount!: number;

  @IsOptional()
  @Percent()
  solidarity_fund_pct?: number;

  @IsOptional()
  @Amount()
  solidarity_fund_amount?: number;

  @IsOptional()
  @Percent()
  subsistence_fund_pct?: number;

  @IsOptional()
  @Amount()
  subsistence_fund_amount?: number;

  /** Retención en la fuente. */
  @IsOptional()
  @Amount()
  retention?: number;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_LINES)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => V1PayrollOtherDeductionDto)
  other_deductions?: V1PayrollOtherDeductionDto[];
}

/** Totals the partner computed: they must match the lines (see `checkPayrollConsistency`). */
export class V1PayrollTotalsDto {
  @Amount()
  earnings!: number;

  @Amount()
  deductions!: number;

  /** earnings - deductions (ComprobanteTotal). */
  @Type(() => Number)
  @IsNumber(money)
  @Min(-MAX_AMOUNT)
  @Max(MAX_AMOUNT)
  net!: number;
}

export class V1CreatePayrollDocumentDto {
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => V1PayrollPeriodDto)
  period!: V1PayrollPeriodDto;

  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => V1PayrollEmployeeDto)
  employee!: V1PayrollEmployeeDto;

  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => V1PayrollPaymentDto)
  payment!: V1PayrollPaymentDto;

  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => V1PayrollEarningsDto)
  earnings!: V1PayrollEarningsDto;

  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => V1PayrollDeductionsDto)
  deductions!: V1PayrollDeductionsDto;

  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => V1PayrollTotalsDto)
  totals!: V1PayrollTotalsDto;
}

/** Query of `GET /v1/payroll-documents`. */
export class V1PayrollDocumentsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;

  @IsOptional()
  @IsIn(['pending', 'accepted', 'rejected', 'error'])
  status?: string;

  /** Period end from (YYYY-MM-DD). */
  @IsOptional()
  @DateOnly()
  period_from?: string;

  /** Period end to (YYYY-MM-DD). */
  @IsOptional()
  @DateOnly()
  period_to?: string;

  /** Employee document number. */
  @IsOptional()
  @IsString()
  @MaxLength(20)
  employee_document?: string;
}
