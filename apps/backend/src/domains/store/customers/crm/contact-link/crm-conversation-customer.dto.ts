import { Type } from 'class-transformer';
import { IsInt, Min } from 'class-validator';

/** Customer of the store a person chose for the conversation. */
export class LinkCrmConversationCustomerDto {
  @Type(() => Number)
  @IsInt({ message: 'Elige un cliente' })
  @Min(1, { message: 'Elige un cliente' })
  customer_id!: number;
}
