import { OmitType, PartialType } from '@nestjs/mapped-types';
import { CreateUserDto } from './create-user.dto';
import { IsOptional, IsDateString, IsInt, Min } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';

/**
 * QUI-577 — `app` and `role_id` are not columns of `users`: `create` consumes
 * them (role assignment + user_settings), but `update` spread them into
 * `prisma.users.update`, so Prisma failed. Roles change through
 * `POST/DELETE organization/users/:userId/roles/:roleId` and the app through
 * `PATCH organization/users/:id/configuration`; the edit modal never sends
 * them. Dropping them here makes the global ValidationPipe answer 400.
 */
export class UpdateUserDto extends PartialType(
  OmitType(CreateUserDto, ['app', 'role_id'] as const),
) {
  @ApiPropertyOptional({
    example: '2025-08-24T12:00:00Z',
    description: 'Último login del usuario (opcional)',
  })
  @IsOptional()
  @IsDateString()
  last_login?: string;

  @ApiPropertyOptional({
    example: 0,
    description: 'Intentos fallidos de login (opcional)',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  failed_login_attempts?: number;

  @ApiPropertyOptional({
    example: '2025-08-25T12:00:00Z',
    description: 'Fecha hasta la que el usuario está bloqueado (opcional)',
  })
  @IsOptional()
  @IsDateString()
  locked_until?: string;
}

/**
 * Body of `PATCH organization/users/:id`. An organization admin edits users of
 * their own organization only, so the user's `organization_id` cannot change
 * from here: it is not part of the body and the global ValidationPipe
 * (`forbidNonWhitelisted`) answers 400. The super-admin console keeps using
 * `UpdateUserDto`, where moving a user between organizations is legitimate.
 */
export class UpdateOrganizationUserDto extends OmitType(UpdateUserDto, [
  'organization_id',
] as const) {}
