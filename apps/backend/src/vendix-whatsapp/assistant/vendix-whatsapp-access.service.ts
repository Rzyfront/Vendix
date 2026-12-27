import { Injectable } from '@nestjs/common';
import { RequestContext } from '../../common/context/request-context.service';
import { resolveStoreAccessContext } from '../../common/utils/user-store-permissions.util';
import { UserRole } from '../../domains/auth/enums/user-role.enum';
import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import { VendixWhatsappConfigService } from '../config/vendix-whatsapp-config.service';

export interface AssistantStore {
  id: number;
  name: string;
}

/** Preguntan dueños y administradores (decisión de Rafael, 24-dic-2026). */
const ASSISTANT_ROLES: string[] = [UserRole.OWNER, UserRole.ADMIN];

/**
 * Quién puede preguntar y por cuál tienda (S16). Se lee de la base en cada
 * mensaje: nada se recuerda entre uno y otro.
 */
@Injectable()
export class VendixWhatsappAccessService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly config: VendixWhatsappConfigService,
  ) {}

  /** Tiendas activas de la persona con las consultas encendidas. */
  async storesFor(user_id: number, now = new Date()): Promise<AssistantStore[]> {
    const runtime = await this.config.runtime();
    if (!runtime.enabled || !runtime.configured || !runtime.assistant_enabled) return [];
    const user = await this.prisma.users.findUnique({
      where: { id: user_id },
      select: { state: true, locked_until: true, organization_id: true },
    });
    if (!user || user.state !== 'active' || (user.locked_until && user.locked_until > now)) return [];
    const roles = await this.prisma.user_roles.findMany({
      where: { user_id, roles: { name: { in: ASSISTANT_ROLES } } },
      select: { store_id: true },
    });
    if (roles.length === 0) return [];
    const every_store = roles.some((role) => role.store_id === null);
    const store_ids = roles.flatMap((role) => (role.store_id === null ? [] : [role.store_id]));
    return this.prisma.stores.findMany({
      where: {
        ...(every_store ? {} : { id: { in: store_ids } }),
        is_active: true,
        organization_id: user.organization_id,
        store_users: { some: { user_id } },
        platform_whatsapp_store_settings: {
          is: { assistant_enabled: true, blocked: false },
        },
      },
      select: { id: true, name: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
  }

  /** La persona puede hablar con Vex por WhatsApp sobre esta tienda. */
  async canAsk(user_id: number, store_id: number): Promise<boolean> {
    return (await this.storesFor(user_id)).some(({ id }) => id === store_id);
  }

  /**
   * Aprobar cambios está encendido en Vendix y en la tienda. No dice quién
   * puede: eso sale de `storesFor` y de los permisos de la persona.
   */
  async approvalsOn(store_id: number): Promise<boolean> {
    if (!(await this.config.runtime()).approvals_enabled) return false;
    const settings = await this.prisma.platform_whatsapp_store_settings.findUnique({
      where: { store_id },
      select: { approvals_enabled: true },
    });
    return settings?.approvals_enabled === true;
  }

  /** Lo que la persona podría hacer con la sesión abierta en esa tienda. */
  context(user_id: number, store_id: number): Promise<RequestContext | null> {
    return resolveStoreAccessContext(this.prisma, user_id, store_id);
  }
}
