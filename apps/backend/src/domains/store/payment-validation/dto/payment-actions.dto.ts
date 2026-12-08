import { Type } from 'class-transformer';
import { IsBoolean, IsInt, IsOptional, IsString, Length, Min } from 'class-validator';

/** QUI-1197 — cuerpos de las acciones del módulo Pagos. */
export class ValidatePaymentDto {
  /** Aviso del banco con el que se valida (opcional: validar a mano sin aviso). */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  notice_id?: number;

  /** Confirma que el aviso no confiable se verificó en el banco. */
  @IsOptional()
  @IsBoolean()
  acknowledge_untrusted?: boolean;
}

export class RejectPaymentDto {
  @IsString()
  @Length(3, 500)
  reason!: string;
}

export class LinkNoticeDto {
  @IsString()
  @Length(1, 60)
  payment_ref!: string;

  @IsOptional()
  @IsBoolean()
  acknowledge_untrusted?: boolean;
}

export class DiscardNoticeDto {
  @IsString()
  @Length(3, 500)
  reason!: string;
}
