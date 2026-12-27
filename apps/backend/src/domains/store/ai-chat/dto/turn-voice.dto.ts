import { IsBoolean, IsOptional, IsUUID } from 'class-validator';

/** Anuncio por voz de cómo terminó un turno: suena una sola vez en total. */
export class TurnVoiceDto {
  @IsUUID()
  stream_id!: string;

  /** La persona no quiere oír datos ni valores en voz alta. */
  @IsOptional()
  @IsBoolean()
  discreet?: boolean;
}
