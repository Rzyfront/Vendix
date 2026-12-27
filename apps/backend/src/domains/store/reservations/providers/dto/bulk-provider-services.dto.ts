import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsIn, IsInt, Min } from 'class-validator';
import { Type } from 'class-transformer';

export const BULK_PROVIDER_SERVICES_ACTIONS = ['assign', 'remove'] as const;
export type BulkProviderServicesAction = (typeof BULK_PROVIDER_SERVICES_ACTIONS)[number];

/** QUI-1425: assign or remove several services of one provider in a single request. */
export class BulkProviderServicesDto {
  @IsIn(BULK_PROVIDER_SERVICES_ACTIONS, { message: 'action debe ser assign o remove' })
  action!: BulkProviderServicesAction;

  @IsArray({ message: 'product_ids debe ser un arreglo de identificadores' })
  @ArrayMinSize(1, { message: 'Selecciona al menos un servicio' })
  @ArrayMaxSize(100, { message: 'Máximo 100 servicios por solicitud' })
  @ArrayUnique({ message: 'product_ids no admite duplicados' })
  @Type(() => Number)
  @IsInt({ each: true, message: 'Cada ID de servicio debe ser un número entero' })
  @Min(1, { each: true })
  product_ids!: number[];
}

export interface BulkProviderServiceResultItem {
  product_id: number;
  status: 'ok' | 'error';
  code?: string;
  message?: string;
}
