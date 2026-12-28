import {
  IsString,
  IsOptional,
  IsBoolean,
  IsNumber,
  IsInt,
  IsArray,
  ValidateNested,
  IsNotEmpty,
  MaxLength,
  Min,
  IsEmail,
  Max,
} from 'class-validator';
import { Type, Transform } from 'class-transformer';
import type { app_type_enum } from '@prisma/client';
import {
  BulkFileHashField,
  BulkFileNameField,
} from '../../../bulk-uploads/dto/bulk-upload-log.dto';

export class BulkEmployeeItemDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  first_name: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  last_name: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(20)
  document_type: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  document_number: string;

  @IsString()
  @IsNotEmpty()
  hire_date: string;

  @IsString()
  @IsNotEmpty()
  contract_type: string;

  @IsNumber()
  @Min(0)
  @Type(() => Number)
  base_salary: number;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  position?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  department?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  cost_center?: string;

  @IsOptional()
  @IsString()
  payment_frequency?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  bank_name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  bank_account_number?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  bank_account_type?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  health_provider?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  pension_fund?: string;

  @IsOptional()
  @IsNumber()
  @Min(1)
  @Max(5)
  @Type(() => Number)
  arl_risk_level?: number;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  severance_fund?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  compensation_fund?: string;

  @IsOptional()
  @IsBoolean()
  @Transform(({ value }) => {
    if (typeof value === 'string') {
      return (
        value.toLowerCase() === 'si' ||
        value.toLowerCase() === 'yes' ||
        value.toLowerCase() === 'true'
      );
    }
    return !!value;
  })
  is_user?: boolean;

  @IsOptional()
  @IsEmail({}, { message: 'Email inválido' })
  @Transform(({ value }) => (value === '' ? undefined : value))
  email?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  phone?: string;
}

export class BulkEmployeeUploadDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => BulkEmployeeItemDto)
  employees: BulkEmployeeItemDto[];
}

/**
 * What one successful row provisioned (universal importer §9.1 regla 3): lets
 * undo remove only the access this row created and never the access the user
 * already had (R14). Additive: it does not change what the writer writes.
 */
export interface BulkEmployeeProvisioningReceipt {
  employee_id: number;
  /** User linked or created by the row; `null` without system access. */
  user_id: number | null;
  /**
   * Email of that user account (§11: the receipt keeps user and email, never
   * the password); `null` without system access. Personal data: purged with
   * the item receipt by the retention rule (§4.4, D15). Not used by undo.
   */
  user_email: string | null;
  /** The row created the `users` record. */
  user_created: boolean;
  /** The row created the `store_users` row of this store. */
  store_user_created: boolean;
  /** `roles.id` of the `user_roles` rows the row created. */
  role_ids_added: number[];
  /**
   * Only when the row changed them on a user it did NOT create: the start
   * store (`users.main_store_id`) and `user_settings.app_type` before and
   * after the provisioning, so undo can put back what the user had (R14)
   * when nobody changed them since. Additive to the contract receipt.
   */
  defaults_changed?: BulkEmployeeDefaultsChanged;
}

/** Start store and app type a row overwrote on an existing user. */
export interface BulkEmployeeDefaultsChanged {
  main_store_id?: { before: number | null; after: number | null };
  app_type?: { before: app_type_enum; after: app_type_enum };
}

/**
 * Additive options of `EmployeesBulkService.uploadEmployees` (universal
 * importer §11 «Aprovisionamiento de accesos», SP31). Without them the legacy
 * path writes exactly what it wrote before (u0-06 characterization; the fixed
 * password of the legacy path goes to its own ticket, R-K19).
 */
export interface UploadEmployeesOptions {
  /**
   * `'invite'`: a user the row creates gets a random password nobody sees
   * (only its hash is stored), stays `pending_verification` and receives the
   * password reset email of `AuthService.forgotPassword`.
   */
  provisioning?: 'invite';
  /** Adds the provisioning `receipt` to every successful row. */
  receipt?: boolean;
}

export class BulkEmployeeItemResultDto {
  employee: any;
  status: 'success' | 'error';
  message: string;
  error?: string;
  action?: 'created' | 'updated' | 'associated';
  user_created?: boolean;
  user_linked?: boolean;
  /** Only on successful rows, with `UploadEmployeesOptions.receipt`. */
  receipt?: BulkEmployeeProvisioningReceipt;
  /**
   * Only with `provisioning: 'invite'` on a row that created a user: the
   * reset email was REQUESTED from `AuthService.forgotPassword` (`false` when
   * the request failed). It does not prove delivery: `forgotPassword` answers
   * the same generic message when the provider rejects the email. The access
   * stays `pending_verification` and the person can ask for it again.
   */
  invitation_requested?: boolean;
  /**
   * Only on failed rows, with `UploadEmployeesOptions.receipt`, when the row
   * had already created a user or store access before failing: `true` when
   * that access was withdrawn again (the failed row leaves no access behind),
   * `false` when withdrawing it failed (the ids are logged).
   */
  access_withdrawn?: boolean;
}

export class BulkEmployeeUploadResultDto {
  success: boolean;
  total_processed: number;
  successful: number;
  failed: number;
  updated: number;
  associated: number;
  users_created: number;
  users_linked: number;
  results: BulkEmployeeItemResultDto[];
}

/** Tope de filas por pagina al confirmar una sesion de carga masiva. */
export const MAX_BULK_EMPLOYEE_UPLOAD_PAGE = 100;

/**
 * Body de `POST store/payroll/employees/bulk/upload-session`. Sin
 * `offset`/`limit` se confirma el archivo completo (modo legacy); con alguno
 * se procesa solo la pagina `[offset, offset + limit)`.
 */
export class BulkEmployeeUploadSessionDto {
  @IsString()
  @IsNotEmpty()
  session_id: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_BULK_EMPLOYEE_UPLOAD_PAGE)
  limit?: number;

  /** QUI-1004 — nombre y huella del archivo (vienen del analyze). */
  @BulkFileNameField()
  file_name?: string;

  @BulkFileHashField()
  file_hash?: string;
}

export class BulkEmployeeUploadSessionResultDto extends BulkEmployeeUploadResultDto {
  total: number;
  offset: number;
  limit: number;
  done: boolean;
}

export class BulkEmployeeAnalysisItemDto {
  row_number: number;
  name: string;
  last_name: string;
  document_type: string;
  document_number: string;
  base_salary: number;
  position?: string;
  department?: string;
  contract_type: string;
  is_user: boolean;
  email?: string;
  action: 'create' | 'update' | 'associate';
  status: 'ready' | 'warning' | 'error';
  warnings: string[];
  errors: string[];
}

export class BulkEmployeeAnalysisResultDto {
  session_id: string;
  total_employees: number;
  ready: number;
  with_warnings: number;
  with_errors: number;
  employees: BulkEmployeeAnalysisItemDto[];
}
