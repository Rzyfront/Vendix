import { normalizeEmail } from '@common/utils/email.util';
import { Transform } from 'class-transformer';
import {
  IsString,
  IsEmail,
  IsOptional,
  IsIn,
  IsInt,
  IsPositive,
  MinLength,
  MaxLength,
  Matches,
} from 'class-validator';
import { ASSIGNABLE_SYSTEM_ROLES } from '@common/utils/role-scope.util';
import {
  IsWhatsappUsername,
  normalizeWhatsappUsernameInput,
} from '@common/utils/whatsapp-username.util';
import {
  IsSellerCode,
  normalizeSellerCodeInput,
} from '../../sellers/seller-code.util';
import { IsStrongPassword } from '../../../../common/validators/password-policy';

/**
 * Roles operativos que un admin de tienda puede asignar al crear un usuario.
 * `carrier` (Vendix Repartos) fuerza app_type=STORE_DELIVERY en el servicio;
 * el resto opera bajo STORE_ADMIN. `owner`/`super_admin` son inmutables y no
 * se asignan por esta vía.
 *
 * QUI-581 — Deriva de `ASSIGNABLE_SYSTEM_ROLES.store`, la matriz canónica de
 * asignación. Antes era una lista literal aparte: coincidía con la matriz por
 * casualidad y habría divergido en el primer rol nuevo, dejando el DTO de alta y
 * el guard de asignación con criterios distintos para la misma pregunta.
 */
export const ASSIGNABLE_STORE_USER_ROLES = ASSIGNABLE_SYSTEM_ROLES.store;

export class CreateStoreUserDto {
  @IsString()
  @MaxLength(100)
  first_name: string;

  @IsString()
  @MaxLength(100)
  last_name: string;

  @IsEmail()
  @MaxLength(255)
  @Transform(({ value }) =>
    typeof value === 'string' ? normalizeEmail(value) : value,
  )
  email: string;

  @IsString()
  @IsStrongPassword()
  password: string;

  @IsOptional()
  @IsString()
  @MinLength(3)
  @MaxLength(50)
  @Matches(/^[a-zA-Z0-9_]+$/)
  username?: string;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  @Matches(/^[\d+#*\s()-]*$/, {
    message:
      'El teléfono solo puede contener números y los símbolos + # * ( ) -',
  })
  phone?: string | null;

  /** QUI-1257 · Usuario de WhatsApp, con o sin «@». Único por tienda. */
  @Transform(normalizeWhatsappUsernameInput)
  @IsOptional()
  @IsWhatsappUsername()
  whatsapp_username?: string | null;

  /** QUI-1284 · Código de vendedor. Único por tienda; vacío lo quita. */
  @Transform(normalizeSellerCodeInput)
  @IsOptional()
  @IsSellerCode()
  seller_code?: string | null;

  /**
   * Rol operativo a asignar. Por defecto `employee` (preserva el
   * comportamiento previo). `carrier` ⇒ app_type=STORE_DELIVERY.
   */
  @IsOptional()
  @IsIn(ASSIGNABLE_STORE_USER_ROLES as unknown as string[])
  role?: string;

  /**
   * QUI-1276 — Id del rol a asignar (`GET /store/roles`): admite también roles
   * personalizados de la tienda y heredados de la organización. Lo autoriza el
   * servicio igual que al editar. Si llega, tiene prioridad sobre `role`.
   */
  @IsOptional()
  @IsInt()
  @IsPositive()
  role_id?: number;
}
