import { Type } from 'class-transformer';
import { IsInt, IsOptional, Min } from 'class-validator';
import { CreateEmployeeDto } from '../../../store/payroll/employees/dto/create-employee.dto';
import { UpdateEmployeeDto } from '../../../store/payroll/employees/dto/update-employee.dto';
import { QueryEmployeeDto } from '../../../store/payroll/employees/dto/query-employee.dto';
import { QueryPayrollRunDto } from '../../../store/payroll/payroll-runs/dto/query-payroll-run.dto';
import { QueryNoveltyDto } from '../../../store/payroll/novelties/dto/query-novelty.dto';
import { QuerySettlementDto } from '../../../store/payroll/settlements/dto/query-settlement.dto';

/** F7b (F7-R13): an employee created from the organization has a primary store. */
export class CreateOrgEmployeeDto extends CreateEmployeeDto {
  @Type(() => Number)
  @IsInt({ message: 'Elige la tienda principal del empleado.' })
  @Min(1, { message: 'Elige la tienda principal del empleado.' })
  primary_store_id!: number;
}

export class UpdateOrgEmployeeDto extends UpdateEmployeeDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  primary_store_id?: number;
}

/** Every organization list can filter by establishment (F7-R17). */
export class QueryOrgEmployeeDto extends QueryEmployeeDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  store_id?: number;
}

export class QueryOrgPayrollRunDto extends QueryPayrollRunDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  store_id?: number;
}

/** QUI-1144: «Retención por regularizar» of the organization, by store. */
export class QueryOrgWithholdingsPendingDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  store_id?: number;
}

export class QueryOrgNoveltyDto extends QueryNoveltyDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  store_id?: number;
}

export class QueryOrgSettlementDto extends QuerySettlementDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  store_id?: number;
}
