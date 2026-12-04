import { IsOptional, IsString, MaxLength } from 'class-validator';

/** FQ3 r2 · P2-2: optional reason kept in the audit trail of the revert. */
export class RevertPayrollApprovalDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}
