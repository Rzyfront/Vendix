import { ApiProperty } from '@nestjs/swagger';
import { ArrayUnique, IsArray, IsIn } from 'class-validator';
import {
  IsPanelSubmoduleOrder,
  PANEL_MODULE_KEYS,
} from '@common/utils/panel-order.util';

/**
 * QUI-1392 · Cuerpo de `PUT /auth/panel-order` (orden propio) y de
 * `PUT /store/settings/panel-order` (orden de la tienda). Claves del catálogo
 * y sin repetir, así que el tamaño queda acotado por el propio catálogo. Con
 * las listas vacías se vuelve al orden de la capa siguiente.
 */
export class SavePanelOrderDto {
  @ApiProperty({ type: [String], example: ['dashboard', 'orders', 'pos'] })
  @IsArray()
  @ArrayUnique()
  @IsIn(PANEL_MODULE_KEYS, { each: true })
  modules: string[];

  @ApiProperty({
    type: 'object',
    additionalProperties: { type: 'array', items: { type: 'string' } },
    example: { orders: ['payments', 'orders_sales'] },
  })
  @IsPanelSubmoduleOrder()
  submodules: Record<string, string[]>;
}
