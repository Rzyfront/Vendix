import { ApiProperty, OmitType } from '@nestjs/swagger';
import {
  IsIn,
  IsNumber,
  IsString,
  IsOptional,
  Min,
  MaxLength,
  IsDateString,
} from 'class-validator';
import { Type } from 'class-transformer';
import {
  EXPENSE_PAYMENT_SOURCES,
  ExpensePaymentSource,
  PayExpenseDto,
} from '../../../expenses/dto/pay-expense.dto';

/**
 * Abono a un anticipo, por monto o por cuota. A diferencia de aprobar o cancelar,
 * siempre dice a dónde entró el dinero.
 */
export class RegisterAdvancePaymentDto extends OmitType(PayExpenseDto, [
  'payment_source',
] as const) {
  @ApiProperty({
    enum: EXPENSE_PAYMENT_SOURCES,
    description:
      'A dónde entró el dinero del abono: `cash` = caja, `bank` = banco, `other` = otro medio. ' +
      'Obligatorio; si la persona no lo dijo, pregúntaselo.',
  })
  @IsIn(EXPENSE_PAYMENT_SOURCES, {
    message:
      'Elige a dónde entró el dinero del abono: caja (cash), banco (bank) u otro medio (other).',
  })
  payment_source: ExpensePaymentSource;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Type(() => Number)
  amount: number;

  /** Lo pendiente que mostraba la pantalla; si ya no coincide, no se cobra. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Type(() => Number)
  expected_pending?: number;

  @IsDateString()
  payment_date: string;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  notes?: string;

  @IsOptional()
  @IsNumber()
  @Type(() => Number)
  installment_id?: number;
}
