import {
  IsNumber,
  IsString,
  IsOptional,
  IsDateString,
  IsIn,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';

export class CreateSettlementDto {
  @IsNumber()
  @Type(() => Number)
  employee_id: number;

  @IsDateString()
  termination_date: string;

  @IsIn([
    'voluntary_resignation',
    'just_cause',
    'without_just_cause',
    'mutual_agreement',
    'contract_expiry',
    'retirement',
    'death',
  ])
  termination_reason: string;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsNumber()
  @Min(0, {
    message: 'Los días de salario pendiente no pueden ser negativos.',
  })
  @Type(() => Number)
  pending_salary_days?: number = 0;

  // Días hábiles de vacaciones que el empleado ya disfrutó o le pagaron durante
  // el contrato. Sin valor se toman las vacaciones registradas en nómina.
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Type(() => Number)
  vacation_days_taken?: number;

  // Fecha de fin de contrato a término fijo: base para calcular la
  // indemnización por terminación anticipada sin justa causa.
  @IsOptional()
  @IsDateString()
  contract_end_date?: string;
}
