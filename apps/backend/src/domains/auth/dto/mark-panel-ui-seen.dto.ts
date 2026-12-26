import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsIn,
  IsNotEmpty,
  IsString,
  MaxLength,
  ValidateIf,
} from 'class-validator';

/**
 * DTO para el endpoint `POST /auth/panel-ui/mark-seen`.
 *
 * Permite al usuario marcar módulos del sidebar como "ya vistos",
 * removiéndolos del badge "Nuevo" de forma persistente: uno (`key`) o todos los
 * que se le mostraron juntos (`keys`).
 */
export class MarkPanelUiSeenDto {
  @ValidateIf((dto: MarkPanelUiSeenDto) => dto.keys === undefined)
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  key?: string;

  @ValidateIf((dto: MarkPanelUiSeenDto) => dto.keys !== undefined)
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  @MaxLength(100, { each: true })
  keys?: string[];

  @IsString()
  @IsNotEmpty()
  @IsIn([
    'STORE_ADMIN',
    'ORG_ADMIN',
    'STORE_ECOMMERCE',
    'STORE_DELIVERY',
    'API_PARTNER_ADMIN',
    'VENDIX_LANDING',
    'VENDIX_ADMIN',
  ])
  app_type: string;
}
