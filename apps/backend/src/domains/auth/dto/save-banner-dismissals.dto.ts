import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsISO8601,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';

/**
 * QUI-1286 · Una decisión sobre un banner informativo del panel: posponerlo
 * hasta una fecha (`snoozed` + `until`) o no volver a mostrarlo (`forever`).
 * `scope` es el panel donde se tomó: `store-<id>`, `org-<id>` o `global`.
 */
export class BannerDismissalItemDto {
  @IsString()
  @Matches(/^(store-\d{1,12}|org-\d{1,12}|global)$/)
  scope: string;

  @IsString()
  @Matches(/^[a-z0-9][a-z0-9-]{0,59}$/)
  banner_id: string;

  @IsIn(['snoozed', 'forever'])
  type: 'snoozed' | 'forever';

  @IsISO8601()
  at: string;

  @IsOptional()
  @IsISO8601()
  until?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  version?: string;
}

/** DTO de `PUT /auth/banner-dismissals`. */
export class SaveBannerDismissalsDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => BannerDismissalItemDto)
  items: BannerDismissalItemDto[];
}
