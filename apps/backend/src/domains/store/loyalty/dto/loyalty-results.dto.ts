import { IsDateString, Matches } from 'class-validator';
import { IsNotAfterDate } from '@common/validators/date-range-order.validator';

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Días completos de la tienda, los dos incluidos. */
export class LoyaltyResultsQueryDto {
  @Matches(DAY)
  @IsDateString()
  @IsNotAfterDate('date_to')
  date_from!: string;

  @Matches(DAY)
  @IsDateString()
  date_to!: string;
}
