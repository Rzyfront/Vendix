import { IsOptional, IsUUID } from 'class-validator';

/** Which turn the browser means; absent = the last one of the conversation. */
export class TurnRefDto {
  @IsOptional()
  @IsUUID()
  stream_id?: string;
}
