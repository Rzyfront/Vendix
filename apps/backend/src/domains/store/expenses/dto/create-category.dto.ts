import { IsString, IsOptional, MaxLength, IsHexColor } from 'class-validator';

export class CreateExpenseCategoryDto {
  @IsString()
  @MaxLength(100)
  name: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  @IsOptional()
  @IsString()
  @IsHexColor()
  color?: string;

  /**
   * Cuenta contable propia de la categoría (subcuenta auxiliar de clase 5, 6
   * o 7). Opcional: vacía o `null` deja la categoría en el mapeo por defecto
   * `expense.approved.expense`.
   */
  @IsOptional()
  @IsString()
  @MaxLength(20)
  account_code?: string | null;
}
