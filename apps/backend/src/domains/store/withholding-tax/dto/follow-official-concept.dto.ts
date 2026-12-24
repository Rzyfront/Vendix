import { IsInt, IsOptional, Min } from 'class-validator';

/** QUI-1208 — concepto propio que seguirá al oficial; sin él se crea uno. */
export class FollowOfficialConceptDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  concept_id?: number;
}
