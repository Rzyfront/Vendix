import { Type } from 'class-transformer';
import {
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { MaxSerializedLength } from '@common/decorators/max-serialized-length.decorator';
import { PRINT_DEFINITION_MAX_SERIALIZED_LENGTH } from '../dto/print-template.dto';

/** Lo que el editor de impresión tiene en pantalla: la definición completa. */
export class PrintTemplateDesignDraftDto {
  /**
   * Same cap as saving a definition: the request is rejected here, before the
   * service clones the draft (a 50 MB body would block the event loop).
   */
  @IsObject()
  @MaxSerializedLength(PRINT_DEFINITION_MAX_SERIALIZED_LENGTH)
  definition!: Record<string, unknown>;
}

/**
 * Handshake del chat «Diseñar con Vex» del editor de impresión. Mismos campos
 * que el de apps y WhatsApp (`conversation_id`), para el panel compartido.
 */
export class PrintTemplateDesignStreamIntentDto {
  @IsString()
  @MinLength(1)
  @MaxLength(4000)
  content!: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  conversation_id?: number;

  @ValidateNested()
  @Type(() => PrintTemplateDesignDraftDto)
  draft!: PrintTemplateDesignDraftDto;

  /**
   * Template the editor has open (library or store). Omit it when the draft is
   * the overrides of the store format: those print merged over their base.
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  template_id?: number;
}
