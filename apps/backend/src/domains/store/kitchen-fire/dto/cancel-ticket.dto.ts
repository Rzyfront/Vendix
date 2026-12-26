import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

/** Pending tickets auto-return ingredients. Later states require a choice. */
export class CancelKitchenTicketDto {
  @IsOptional()
  @IsIn(['reuse', 'waste'])
  disposition?: 'reuse' | 'waste';

  /** QUI-1349 — why; the board asks for it, older clients do not send it. */
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  reason?: string;
}
