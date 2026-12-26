import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditAction, AuditService } from '@common/audit/audit.service';
import { RequestContextService } from '@common/context/request-context.service';
import { emailEquals } from '@common/utils/email.util';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { revokeMcpKeysOfUser } from '../../store/integrations/api-keys/api-key.util';
import { LoginLockoutService } from './login-lockout.service';

/** Columnas que se leen antes de cambiar la contraseña. */
export const ADMIN_UNLOCK_SELECT = {
  id: true,
  email: true,
  organization_id: true,
  main_store_id: true,
  locked_until: true,
  user_roles: { select: { roles: { select: { name: true } } } },
} as const satisfies Prisma.usersSelect;

export type AdminUnlockAccount = Prisma.usersGetPayload<{
  select: typeof ADMIN_UNLOCK_SELECT;
}>;

/** Rol de los clientes de la tienda en línea; cualquier otro es del panel. */
const CUSTOMER_ROLE = 'customer';

/** ¿La cuenta tiene algún rol del panel (cualquiera distinto de cliente)? */
function hasPanelRole(account: AdminUnlockAccount): boolean {
  return account.user_roles.some(
    (assignment) => assignment.roles?.name !== CUSTOMER_ROLE,
  );
}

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
  private readonly logger = new Logger(AdminPasswordUnlockService.name);

  constructor(
    private readonly loginLockout: LoginLockoutService,
    private readonly audit: AuditService,
    private readonly prisma: GlobalPrismaService,
  ) {}

  /**
   * Borra el bloqueo y el conteo en Redis de la cuenta (antes y después del
   * cambio, por si el mismo guardado cambió el correo) y audita quién
   * desbloqueó, solo si había un bloqueo vigente.
   *
   * El bloqueo del panel y la cubeta por cuenta son globales por correo: solo
   * se borran si la cuenta tiene un rol del panel y ninguna otra cuenta, de
   * cualquier organización, tiene un rol del panel con ese mismo correo. Si
   * no, se borra únicamente el bloqueo de la tienda en línea de su
   * organización.
   *
   * También desconecta las inteligencias artificiales de la persona (QUI-1385).
   */
  async afterPasswordSet(
    before: AdminUnlockAccount,
    source: AdminPasswordSource,
    after?: Pick<AdminUnlockAccount, 'email' | 'organization_id'>,
  ): Promise<void> {
    await revokeMcpKeysOfUser(this.prisma.withoutScope(), before.id);
    let wasLocked = await this.loginLockout.clearAccount(before, {
      panel: await this.ownsPanelEmail(before, before.email),
    });
    if (
      after &&
      (after.email !== before.email ||
        after.organization_id !== before.organization_id)
    ) {
      const panel = await this.ownsPanelEmail(before, after.email);
      wasLocked =
        (await this.loginLockout.clearAccount(after, { panel })) || wasLocked;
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

  /**
   * ¿El bloqueo del panel de `email` es solo de esta cuenta? Lo es si tiene un
   * rol del panel y ninguna otra cuenta (de cualquier organización) tiene un
   * rol del panel con el mismo correo. Si la consulta falla, no se borra.
   */
  private async ownsPanelEmail(
    account: AdminUnlockAccount,
    email: string | null,
  ): Promise<boolean> {
    if (!email || !hasPanelRole(account)) return false;
    try {
      const other = await this.prisma.withoutScope().users.findFirst({
        where: {
          email: emailEquals(email),
          id: { not: account.id },
          user_roles: { some: { roles: { name: { not: CUSTOMER_ROLE } } } },
        },
        select: { id: true },
      });
      return !other;
    } catch (error) {
      this.logger.warn(
        `ownsPanelEmail: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }
}
