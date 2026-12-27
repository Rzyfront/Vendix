import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Min } from 'class-validator';

export const EXPENSE_PAYMENT_SOURCES = ['cash', 'bank', 'other'] as const;
/** De dónde salió el dinero de un gasto: caja, banco u otro medio. */
export type ExpensePaymentSource = (typeof EXPENSE_PAYMENT_SOURCES)[number];

export class PayExpenseDto {
  @IsIn(EXPENSE_PAYMENT_SOURCES, {
    message: 'Elige de dónde salió el dinero: caja, banco u otro medio.',
  })
  payment_source: ExpensePaymentSource;

  /** Caja abierta de la que salió (solo `cash`). Sin ella: la propia o la única abierta. */
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'La caja elegida no es válida.' })
  @Min(1, { message: 'La caja elegida no es válida.' })
  cash_session_id?: number;

  /** Cuenta bancaria de la que salió (solo `bank`). */
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'La cuenta bancaria elegida no es válida.' })
  @Min(1, { message: 'La cuenta bancaria elegida no es válida.' })
  bank_account_id?: number;
}
