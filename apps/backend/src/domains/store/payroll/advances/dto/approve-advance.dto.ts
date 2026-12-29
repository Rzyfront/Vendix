import { ApiProperty, OmitType, PartialType } from '@nestjs/swagger';
import {
  IsIn,
  IsNumber,
  IsString,
  IsOptional,
  Min,
  IsInt,
  MaxLength,
} from 'class-validator';
import { Type } from 'class-transformer';
import {
  EXPENSE_PAYMENT_SOURCES,
  ExpensePaymentSource,
} from '../../../expenses/dto/pay-expense.dto';
import { AdvanceMoneyOriginDto } from './advance-money-origin.dto';

/** Aprobar entrega el dinero: siempre dice de dónde sale. */
export class ApproveAdvanceDto extends OmitType(AdvanceMoneyOriginDto, [
  'payment_source',
] as const) {
  @ApiProperty({
    enum: EXPENSE_PAYMENT_SOURCES,
    description:
      'De dónde sale el dinero del anticipo: `cash` = caja, `bank` = banco, `other` = otro medio. ' +
      'Obligatorio; si la persona no lo dijo, pregúntaselo.',
  })
  @IsIn(EXPENSE_PAYMENT_SOURCES, {
    message:
      'Elige de dónde sale el dinero del anticipo: caja (cash), banco (bank) u otro medio (other).',
  })
  payment_source: ExpensePaymentSource;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Type(() => Number)
  amount_approved?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Type(() => Number)
  installments?: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

/** Lo que recibe el asistente para aprobar, rechazar o cancelar: el origen lo exige solo al aprobar. */
export class DecideAdvanceDto extends PartialType(ApproveAdvanceDto) {}
