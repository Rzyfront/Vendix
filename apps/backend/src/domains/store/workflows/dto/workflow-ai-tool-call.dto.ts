import { IsOptional, IsString, MaxLength } from 'class-validator';

/** QUI-1225: a person rejects a pending AI tool call (optional reason). */
export class RejectAiToolCallDto {
  @IsOptional() @IsString() @MaxLength(300) reason?: string;
}
