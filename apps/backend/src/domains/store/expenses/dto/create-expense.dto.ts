import {
  IsString,
  IsNumber,
  IsDateString,
  IsOptional,
  MaxLength,
  IsDecimal,
  IsArray,
  ValidateNested,
  Max,
} from 'class-validator';
import { Type } from 'class-transformer';

/** Largest value the `Decimal(12, 2)` / `Decimal(10, 2)` columns can hold. */
const MAX_AMOUNT = 9_999_999_999.99;
const MAX_QUANTITY = 99_999_999.99;

// These messages reach the person who saves the expense (QUI-1270).
const AMOUNT_MESSAGE = 'El monto debe ser un número de máximo 9.999.999.999,99.';
const DESCRIPTION_MESSAGE =
  'La descripción no puede superar los 500 caracteres.';

export class ExpenseLineItemDto {
  @IsString({ message: 'La descripción debe ser un texto.' })
  @MaxLength(500, { message: DESCRIPTION_MESSAGE })
  description: string;

  @IsNumber({}, { message: 'La cantidad debe ser un número.' })
  @Max(MAX_QUANTITY, {
    message: 'La cantidad no puede superar 99.999.999,99.',
  })
  @Type(() => Number)
  quantity: number;

  @IsNumber({}, { message: 'El precio unitario debe ser un número.' })
  @Max(MAX_AMOUNT, {
    message: 'El precio unitario no puede superar 9.999.999.999,99.',
  })
  @Type(() => Number)
  unit_price: number;

  @IsNumber({}, { message: AMOUNT_MESSAGE })
  @Max(MAX_AMOUNT, { message: AMOUNT_MESSAGE })
  @Type(() => Number)
  amount: number;

  @IsOptional()
  @IsNumber()
  @Type(() => Number)
  line_index?: number;
}

export class CreateExpenseDto {
  @IsOptional()
  @IsNumber()
  @Type(() => Number)
  category_id?: number;

  @IsNumber({}, { message: AMOUNT_MESSAGE })
  @Max(MAX_AMOUNT, { message: AMOUNT_MESSAGE })
  @Type(() => Number)
  amount: number;

  @IsOptional()
  @IsString()
  @MaxLength(10, {
    message: 'La moneda debe ser un código corto, por ejemplo COP.',
  })
  currency?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500, { message: DESCRIPTION_MESSAGE })
  description?: string;

  @IsDateString(
    {},
    { message: 'La fecha del gasto no es válida. Elígela de nuevo.' },
  )
  expense_date: string;

  @IsOptional()
  @IsString()
  receipt_url?: string;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ExpenseLineItemDto)
  items?: ExpenseLineItemDto[];
}
