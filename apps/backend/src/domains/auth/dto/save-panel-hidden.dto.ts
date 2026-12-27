import { ApiProperty } from '@nestjs/swagger';
import { IsIn } from 'class-validator';
import type { HideablePanel } from '@common/access/panel-order';
import {
  HIDEABLE_PANELS,
  IsPanelModules,
  IsPanelSubmodules,
} from '@common/utils/panel-hidden.util';

/**
 * QUI-1392 · Cuerpo de `PUT /auth/panel-hidden`: lo que la persona oculta de su
 * propio menú. Viaja completo; con las listas vacías vuelve a ver todo.
 */
export class SavePanelHiddenDto {
  @ApiProperty({ enum: HIDEABLE_PANELS })
  @IsIn(HIDEABLE_PANELS)
  app_type: HideablePanel;

  @ApiProperty({ type: [String], example: ['marketing'] })
  @IsPanelModules()
  modules: string[];

  @ApiProperty({
    type: 'object',
    additionalProperties: { type: 'array', items: { type: 'string' } },
    example: { orders: ['orders_layaway'] },
  })
  @IsPanelSubmodules()
  submodules: Record<string, string[]>;
}
