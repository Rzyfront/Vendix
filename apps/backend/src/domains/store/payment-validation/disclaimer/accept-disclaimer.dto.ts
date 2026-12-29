import { IsInt } from 'class-validator';

export class AcceptDisclaimerDto {
  /** Versión del texto que la persona leyó en pantalla. */
  @IsInt()
  version: number;
}
