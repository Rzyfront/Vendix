import { Equals, IsBoolean, IsNotEmpty, IsOptional, IsString, Matches, MaxLength } from 'class-validator';

const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;
const CLOCK_MESSAGE = 'Usa una hora como 21:00';

export class StartVendixWhatsappLinkDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  password: string;

  /** Casilla que la persona marca: nunca viene marcada. */
  @Equals(true, { message: 'Acepta el permiso para recibir avisos por WhatsApp' })
  consent: boolean;

  /** Versión del texto que leyó. */
  @IsString()
  @MaxLength(20)
  consent_version: string;
}

export class UpdateQuietHoursDto {
  @IsBoolean()
  enabled: boolean;

  @Matches(CLOCK, { message: CLOCK_MESSAGE })
  start: string;

  @Matches(CLOCK, { message: CLOCK_MESSAGE })
  end: string;
}

export class UpdateVendixWhatsappSwitchDto {
  @IsBoolean()
  enabled: boolean;
}

export class UpdateVendixWhatsappNoticeDto {
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  /** «Enviar siempre»: también en el horario sin mensajes. */
  @IsOptional()
  @IsBoolean()
  always?: boolean;
}
