import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

/**
 * Body de `POST /store/ai-chat/speech`: texto de lectura en voz de Vexi
 * (ej. «Probar voz» en el panel para cualquier usuario con acceso al chat).
 */
export class SynthesizeChatSpeechDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(12000)
  text!: string;
}
