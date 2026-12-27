import { IsOptional, IsString, MaxLength } from 'class-validator';

import { TrimString } from '../../../../../common/decorators/trim-string.decorator';

/** DIAN data of the platform's payroll. The NIT comes from its fiscal identity. */
export class PlatformPayrollDianDto {
  @IsOptional()
  @TrimString()
  @IsString()
  @MaxLength(100)
  software_id?: string;

  @IsOptional()
  @TrimString()
  @IsString()
  @MaxLength(100)
  software_pin?: string;

  @IsOptional()
  @TrimString()
  @IsString()
  @MaxLength(100)
  test_set_id?: string;
}
