import { IsInt, Min, ValidateIf } from 'class-validator';

/**
 * Body of `PATCH /store/dispatch-routes/:id/carrier-assignment` (QUI-660).
 *
 * `driver_user_id` is the carrier (role `carrier`, member of the store) that
 * will see and operate the route in the Repartos app. An explicit `null`
 * removes the carrier (only allowed while the route is `draft`).
 */
export class AssignCarrierDto {
  @ValidateIf((_obj, value) => value !== null)
  @IsInt()
  @Min(1)
  driver_user_id!: number | null;
}
