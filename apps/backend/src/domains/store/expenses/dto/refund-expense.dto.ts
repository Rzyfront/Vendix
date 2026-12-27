import { Type } from 'class-transformer';
import {
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from 'class-validator';

export class RefundExpenseDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason: string;

  /** Caja abierta que recibe el dinero. Sin ella: la de la salida, la propia o la única abierta. */
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'La caja elegida no es válida.' })
  @Min(1, { message: 'La caja elegida no es válida.' })
  cash_session_id?: number;
}
