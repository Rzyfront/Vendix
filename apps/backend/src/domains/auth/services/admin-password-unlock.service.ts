import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditAction, AuditService } from '@common/audit/audit.service';
import { RequestContextService } from '@common/context/request-context.service';
import { LoginLockoutService } from './login-lockout.service';

/** Columnas que se leen antes de cambiar la contraseña. */
export const ADMIN_UNLOCK_SELECT = {
  id: true,
  email: true,
  organization_id: true,
  main_store_id: true,
  locked_until: true,
} as const satisfies Prisma.usersSelect;

export type AdminUnlockAccount = Prisma.usersGetPayload<{
  select: typeof ADMIN_UNLOCK_SELECT;
}>;

/** Se agregan al mismo `update` que guarda la contraseña nueva. */
export const ADMIN_UNLOCK_RESET_DATA = {
  failed_login_attempts: 0,
  locked_until: null,
} as const;

/** Pantalla desde la que un administrador cambió la contraseña. */
export type AdminPasswordSource =
  | 'organization_users'
  | 'store_users'
  | 'superadmin_users';

/**
 * QUI-1264 — cuando otra persona (un administrador) fija la contraseña de un
 * usuario, la cuenta queda desbloqueada en el panel y en la tienda en línea.
 *
 * Solo desbloquea: no verifica el correo (eso exige el enlace que llega al
 * correo) ni cambia el estado de la cuenta, así que una cuenta suspendida o
 * archivada sigue igual.
 */
@Injectable()
export class AdminPasswordUnlockService {
  constructor(
    private readonly loginLockout: LoginLockoutService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Borra el bloqueo y el conteo en Redis de la cuenta (antes y después del
   * cambio, por si el mismo guardado cambió el correo) y audita quién
   * desbloqueó, solo si había un bloqueo vigente.
   */
  async afterPasswordSet(
    before: AdminUnlockAccount,
    source: AdminPasswordSource,
    after?: Pick<AdminUnlockAccount, 'email' | 'organization_id'>,
  ): Promise<void> {
    let wasLocked = await this.loginLockout.clearAccount(before);
    if (
      after &&
      (after.email !== before.email ||
        after.organization_id !== before.organization_id)
    ) {
      wasLocked = (await this.loginLockout.clearAccount(after)) || wasLocked;
    }
    const lockedInDatabase =
      !!before.locked_until && before.locked_until > new Date();
    if (!wasLocked && !lockedInDatabase) return;

    await this.audit.logAuth(before.id, AuditAction.ACCOUNT_UNLOCKED, {
      method: 'admin_password_change',
      source,
      unlocked_by: RequestContextService.getContext()?.user_id,
      organization_id: before.organization_id,
      store_id: before.main_store_id ?? undefined,
    });
  }
}
