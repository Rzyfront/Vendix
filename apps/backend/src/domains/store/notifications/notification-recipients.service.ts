import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { CUSTOMER_ROLE_NAME, ORGANIZATION_WIDE_ROLES } from '../../../common/utils/vendix-user.util';
import { SESSION_BLOCKED_USER_STATES } from '../../auth/constants/account-state.constants';

/**
 * - `staff`: personal ACTIVO de la tienda (recibe campana, dispositivo y, si lo
 *   pidió, correo).
 * - `customer`: cliente final de la tienda. Solo lo acepta el puente legado
 *   `sendToUser` (avisos al comprador: estado de su pedido, reagenda de su
 *   reserva…): campana + dispositivo, nunca correo.
 */
export type NotificationRecipientKind = 'staff' | 'customer';

export interface NotificationRecipient {
  user_id: number;
  kind: NotificationRecipientKind;
  email: string | null;
  first_name: string | null;
}

export interface ClassifyRecipientsOptions {
  /** Acepta clientes finales vinculados a la tienda (solo `sendToUser`). */
  allow_store_customers?: boolean;
}

/**
 * Quién puede recibir un aviso personal de UNA tienda (plan §3.3). Corre sin
 * contexto (crons, listeners), así que la tienda va siempre explícita.
 *
 * Criterio, igual al del resto del repo (`vendix-user.util.ts`,
 * `store-users.service.ts#staffLookup`, `crm-access.ts`):
 * 1. Tiene vínculo con la tienda (`store_users` de ESA tienda). Sin vínculo no
 *    recibe nada: nunca se avisa a alguien de otra tienda.
 * 2. Es personal de la tienda si tiene al menos un rol distinto de `customer`
 *    que aplique a esa tienda: asignado a la tienda (`user_roles.store_id`) o
 *    a toda su organización (`store_id` null y misma organización).
 * 3. Ese personal solo recibe si su usuario está `active` (dado de baja = nada).
 * 4. Quien no es personal de la tienda es cliente: solo recibe si el llamador
 *    lo permite (`allow_store_customers`).
 */
/**
 * Roles that administer a store: who hears about a problem only an
 * administrator can fix (QUI-1196). Same names the PQR notices use,
 * lower and upper case (Postgres compares case-sensitive).
 */
export const STORE_ADMIN_ROLE_NAMES: readonly string[] = [
  'owner',
  'admin',
  'store_admin',
  'STORE_ADMIN',
  'org_admin',
  'ORG_ADMIN',
];

/** How long the people of a store's chosen roles are reused (ms). */
export const ROLE_USERS_TTL_MS = 10_000;

@Injectable()
export class NotificationRecipientsService {
  /** People holding the chosen roles, per store and role set, for a short burst. */
  private readonly roleUsers = new Map<string, { at: number; ids: Promise<number[]> }>();

  constructor(private readonly global_prisma: GlobalPrismaService) {}

  /**
   * `user_roles` filter of a role that applies to the store, same rule as
   * `classify`: assigned to the store, or to the whole organization
   * (`store_id` null) of a user of the store's organization. The user must be
   * linked to the store.
   */
  private roleScope(store_id: number): Prisma.user_rolesWhereInput {
    return {
      OR: [{ store_id }, { store_id: null, users: { organizations: { stores: { some: { id: store_id } } } } }],
      users: { store_users: { some: { store_id } } },
    };
  }

  /**
   * Users linked to the store that hold one of `role_ids` in it: assigned to
   * the store or to its whole organization (`user_roles.store_id` null), same
   * rule as `classify`. Only candidates: `classify` still drops anyone who is
   * not active staff of the store. The answer is reused for
   * {@link ROLE_USERS_TTL_MS} (an emitter that loops, such as a bulk stock
   * adjustment, reads it once); a failed read is not reused.
   */
  async userIdsByRoles(store_id: number, role_ids: number[]): Promise<number[]> {
    const ids = [...new Set(role_ids.filter((id) => Number.isInteger(id) && id > 0))].sort((a, b) => a - b);
    if (ids.length === 0) return [];
    const key = `${store_id}|${ids.join(',')}`;
    const now = Date.now();
    const kept = this.roleUsers.get(key);
    if (kept && now - kept.at < ROLE_USERS_TTL_MS) return kept.ids;
    for (const [id, entry] of this.roleUsers) {
      if (now - entry.at >= ROLE_USERS_TTL_MS) this.roleUsers.delete(id);
    }
    const read = this.readRoleUsers(store_id, ids);
    read.catch(() => {
      if (this.roleUsers.get(key)?.ids === read) this.roleUsers.delete(key);
    });
    this.roleUsers.set(key, { at: now, ids: read });
    return read;
  }

  private async readRoleUsers(store_id: number, ids: number[]): Promise<number[]> {
    const assignments = await this.global_prisma.user_roles.findMany({
      where: {
        role_id: { in: ids },
        ...this.roleScope(store_id),
      },
      select: { user_id: true },
    });
    return [
      ...new Set(
        assignments
          .map((a) => a.user_id)
          .filter((id): id is number => typeof id === 'number'),
      ),
    ];
  }

  /**
   * Users linked to the store holding an administrator role in it
   * (`STORE_ADMIN_ROLE_NAMES`), assigned to the store or to its whole
   * organization. Only candidates: `classify` still keeps the active staff.
   */
  async adminUserIds(store_id: number): Promise<number[]> {
    const assignments = await this.global_prisma.user_roles.findMany({
      where: {
        roles: { name: { in: [...STORE_ADMIN_ROLE_NAMES] } },
        ...this.roleScope(store_id),
      },
      select: { user_id: true },
    });
    return [
      ...new Set(
        assignments
          .map((a) => a.user_id)
          .filter((id): id is number => typeof id === 'number'),
      ),
    ];
  }

  /**
   * Users linked to the store holding some role other than `customer`:
   * candidates for a notice to the whole staff (customers are filtered in the
   * query, a store may have thousands). `classify` still keeps only the
   * active staff whose role applies to this store.
   */
  async staffUserIds(store_id: number): Promise<number[]> {
    const links = await this.global_prisma.store_users.findMany({
      where: {
        store_id,
        user: { user_roles: { some: { roles: { name: { not: CUSTOMER_ROLE_NAME } } } } },
      },
      select: { user_id: true },
    });
    return [...new Set(links.map((link) => link.user_id))];
  }

  /**
   * E-mail of someone Flujos already chose, checked again when their silence
   * ends (QUI-1395). Wider than `classify`, same reach as the sender
   * (`WorkflowAssignmentService`): linked to the store, or owner or admin of
   * its organization without a store row. `null` when the person can no longer
   * sign in, lost that reach or has no e-mail.
   */
  async workflowEmail(store_id: number, user_id: number): Promise<string | null> {
    const user = await this.global_prisma.users.findFirst({
      where: {
        id: user_id,
        state: { notIn: [...SESSION_BLOCKED_USER_STATES] },
        OR: [
          { store_users: { some: { store_id } } },
          {
            organizations: { stores: { some: { id: store_id } } },
            user_roles: { some: { store_id: null, roles: { name: { in: [...ORGANIZATION_WIDE_ROLES] } } } },
          },
        ],
      },
      select: { email: true },
    });
    return user?.email?.trim() || null;
  }

  async classify(
    store_id: number,
    user_ids: number[],
    options: ClassifyRecipientsOptions = {},
  ): Promise<Map<number, NotificationRecipient>> {
    const result = new Map<number, NotificationRecipient>();
    const ids = [...new Set(user_ids.filter((id) => Number.isInteger(id) && id > 0))];
    if (ids.length === 0) return result;

    const store = await this.global_prisma.stores.findUnique({
      where: { id: store_id },
      select: { organization_id: true },
    });
    if (!store) return result;

    const links = await this.global_prisma.store_users.findMany({
      where: { store_id, user_id: { in: ids } },
      select: {
        user: {
          select: {
            id: true,
            state: true,
            email: true,
            first_name: true,
            organization_id: true,
            user_roles: {
              select: { store_id: true, roles: { select: { name: true } } },
            },
          },
        },
      },
    });

    for (const { user } of links) {
      if (!user || result.has(user.id)) continue;
      const hasStaffRoleHere = user.user_roles.some((assignment) => {
        const name = assignment.roles?.name;
        if (!name || name === CUSTOMER_ROLE_NAME) return false;
        if (assignment.store_id === store_id) return true;
        return (
          assignment.store_id === null &&
          user.organization_id === store.organization_id
        );
      });

      let kind: NotificationRecipientKind | null = null;
      if (hasStaffRoleHere) {
        kind = user.state === 'active' ? 'staff' : null;
      } else if (options.allow_store_customers) {
        kind = 'customer';
      }
      if (!kind) continue;

      result.set(user.id, {
        user_id: user.id,
        kind,
        email: user.email?.trim() || null,
        first_name: user.first_name ?? null,
      });
    }
    return result;
  }
}
