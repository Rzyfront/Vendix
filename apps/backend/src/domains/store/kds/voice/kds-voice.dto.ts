import { Transform } from 'class-transformer';
import { IsString, Length, Matches } from 'class-validator';

/**
 * Tope de una frase del tablero. La más larga (pedido nuevo con tres platos)
 * cabe; un texto libre para leer en voz alta, no. Espejo en el frontend:
 * `KDS_PHRASE_MAX_LENGTH` (`kds-voice-phrases.util.ts`).
 */
export const KDS_VOICE_TEXT_MAX_LENGTH = 240;

/** Body de `POST /store/kds/voice`: una frase corta del tablero de cocina. */
export class SpeakKdsPhraseDto {
  @Transform(({ value }) =>
    typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : value,
  )
  @IsString()
  @Length(1, KDS_VOICE_TEXT_MAX_LENGTH)
  @Matches(/\p{L}/u, { message: 'La frase debe tener al menos una letra' })
  text!: string;
}
