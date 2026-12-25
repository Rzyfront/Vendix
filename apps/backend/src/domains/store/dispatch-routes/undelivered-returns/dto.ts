import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Min } from 'class-validator';

export class UndeliveredReturnsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  order_id?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  route_id?: number;
}

export class DecideUndeliveredReturnDto {
  /** `replacement` = se repone después; `later` = sigue por decidir. */
  @IsIn(['replacement', 'later'])
  decision: 'replacement' | 'later';
}
