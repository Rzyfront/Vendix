import { IsOptional, IsString, MaxLength } from 'class-validator';

export class DeliverFromOrderDto {
  /** Quién lleva el despacho. */
  @IsOptional()
  @IsString()
  @MaxLength(255)
  courier_name?: string;
}
