import {
  IsDateString,
  IsIn,
  IsOptional,
  IsString,
  Matches,
} from 'class-validator';
import {
  SETTLEMENT_EXPENSE_MONTHS,
  SettlementExpenseMonth,
} from '../settlement-expense-date';

export class ApproveSettlementDto {
  @IsOptional()
  @IsString()
  notes?: string;

  /** QUI-1454: en qué mes queda el gasto. Sin él, el día en que se aprueba. */
  @IsOptional()
  @IsIn(SETTLEMENT_EXPENSE_MONTHS)
  expense_month?: SettlementExpenseMonth;

  /** Fecha exacta que vio quien aprueba (YYYY-MM-DD). Obligatoria con `custom`. */
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @IsDateString({ strict: true })
  expense_date?: string;
}
