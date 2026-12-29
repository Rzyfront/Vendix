import {
  IsBoolean,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

/** Clave que guarda el navegador de ese equipo. */
export class KitchenPrintDeviceKeyDto {
  @IsUUID()
  device_key!: string;
}

export class KitchenPrintStatusQueryDto {
  @IsOptional()
  @IsUUID()
  device_key?: string;
}

/** «Este equipo imprime las comandas». */
export class MarkKitchenPrintDeviceDto extends KitchenPrintDeviceKeyDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name!: string;
}

/** Cómo le fue al navegador con la hoja que tomó. */
export class FinishKitchenPrintDto {
  @IsUUID()
  claim_id!: string;

  @IsBoolean()
  ok!: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  error?: string;
}
