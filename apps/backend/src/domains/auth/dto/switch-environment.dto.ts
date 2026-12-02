import {
  IsString,
  IsOptional,
  IsArray,
  ArrayMaxSize,
  IsInt,
} from 'class-validator';

export class SwitchEnvironmentDto {
  @IsString()
  target_environment: string;

  @IsOptional()
  @IsString()
  store_slug?: string;

  /**
   * QUI-1093: sessions the owner chose to close to enter a store whose plan
   * reached its concurrent session limit.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsInt({ each: true })
  close_session_ids?: number[];
}
