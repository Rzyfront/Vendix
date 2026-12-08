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
  /**
   * Confirma que se revisó en el banco un enlace fuera de lo esperado: aviso
   * fuera de la ventana del pago o a una cuenta no configurada. Es distinto de
   * `acknowledge_untrusted`: cada riesgo se confirma por separado.
   */
  @IsOptional()
  @IsBoolean()
  acknowledge_warnings?: boolean;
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
  /**
   * Confirma que se revisó en el banco un enlace fuera de lo esperado: aviso
   * fuera de la ventana del pago o a una cuenta no configurada. Es distinto de
   * `acknowledge_untrusted`: cada riesgo se confirma por separado.
   */
  @IsOptional()
  @IsBoolean()
  acknowledge_warnings?: boolean;
}

export class DiscardNoticeDto {
  @IsString()
  @Length(3, 500)
  reason!: string;
}
