import { Injectable } from '@nestjs/common';
import {
  MCP_KEYS_WHERE,
  revokeMcpKeysOfUser,
} from '../integrations/api-keys/api-key.util';
import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import {
  AuditAction,
  AuditResource,
  AuditService,
} from '../../../common/audit/audit.service';
import {
  GEOIP_ATTRIBUTION,
  GeoIpService,
} from '../../../common/geoip/geoip.service';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import {
  LOGIN_LOCK_MAX_ATTEMPTS,
  LOGIN_LOCK_MS,
} from '../../../common/utils/login-lockout.util';
import {
  resolveLocalDateRange,
  resolveStoreTimezoneOrDefault,
} from '../../../common/utils/store-timezone.util';
import {
  CUSTOMER_ROLE_NAME,
  storeStaffWhere,
  vendixUserWhere,
  withVendixActor,
} from '../../../common/utils/vendix-user.util';
import {
  describeDevice,
  SESSION_CLOSED_FROM_SECURITY_REASON,
} from '../../auth/services/concurrent-sessions.service';
import { QueryStoreAuditDto, SecurityPageDto } from './dto';
import {
  ACCESS_ACTIONS,
  AUDIT_LISTED_ACTIONS,
  AUDIT_NOISE_ACTIONS,
  SECURITY_CLOSE_PERMISSION,
  STAFF_SESSION_APP_TYPES,
} from './store-security.constants';

const SUPER_ADMIN_ROLE = 'super_admin';
const PEOPLE_LIMIT = 200;

/** Rango de quien puede cerrar a quién: nunca a alguien por encima. */
const ROLE_RANK: Record<string, number> = {
  [SUPER_ADMIN_ROLE]: 3,
  owner: 2,
  admin: 1,
};

interface RankedRole {
  name: string;
  organization_id: number | null;
}

/** Lo que `JwtStrategy` deja en `req.user` y usa este módulo. */
export interface SecurityActor {
  id: number;
  store_id?: number | null;
  session_key?: string | null;
  user_roles?: { roles: RankedRole | null }[];
  permissions?: { name: string }[];
}

export interface ClientInfo {
  ip_address?: string;
  user_agent?: string;
}

interface StoreScope {
  storeId: number;
  organizationId: number;
}

export interface StoreSessionView {
  id: number;
  user_id: number;
  user_name: string;
  roles: string[];
  device: string;
  /** Lugar aproximado de la IP; `null` si no se conoce. */
  location: string | null;
  ip_address: string | null;
  last_activity: Date | null;
  is_current: boolean;
  can_close: boolean;
}

export interface CloseSessionsResult {
  closed: number;
  /** Sesiones que siguen abiertas por ser de alguien con más rango. */
  skipped: number;
  /** Conexiones de inteligencia artificial que se desconectaron. */
  disconnected: number;
  /** Personas con más rango cuya inteligencia artificial sigue conectada. */
  still_connected?: number;
}

const PERSON_SELECT = {
  id: true,
  first_name: true,
  last_name: true,
  username: true,
} satisfies Prisma.usersSelect;

function personName(
  user: {
    first_name: string | null;
    last_name: string | null;
    username?: string | null;
  } | null,
): string {
  return (
    [user?.first_name, user?.last_name].filter(Boolean).join(' ').trim() ||
    user?.username ||
    'Usuario'
  );
}

/**
 * QUI-1228 · Configuración → Seguridad.
 *
 * Usa el cliente global a propósito: `refresh_tokens` y `audit_logs` no tienen
 * scope automático. Por eso TODA consulta sale de `scopeOf`, que fija la tienda
 * del token (la misma con la que se resolvieron los permisos) y su
 * organización.
 */
@Injectable()
export class StoreSecurityService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly audit: AuditService,
    private readonly geoIp: GeoIpService,
  ) {}

  async sessions(actor: SecurityActor, query: SecurityPageDto) {
    const scope = await this.scopeOf(actor);
    const { page, limit, skip } = this.pageOf(query);
    const where = this.openSessionsWhere(scope);
    const [total, rows] = await Promise.all([
      this.prisma.refresh_tokens.count({ where }),
      this.findSessions(scope, where, { skip, take: limit }),
    ]);
    const rank = this.actorRank(actor);
    const may_close = !!actor.permissions?.some(
      ({ name }) => name === SECURITY_CLOSE_PERMISSION,
    );
    const places = await this.placesOf(rows);
    const data = rows.map((row): StoreSessionView => {
      const mine = this.isProtected(row, actor);
      return {
        id: row.id,
        user_id: row.user_id as number,
        user_name: personName(row.users),
        roles: this.roleNames(row),
        device: describeDevice(row.user_agent),
        location: this.placeOf(places, row.ip_address),
        ip_address: row.ip_address,
        last_activity: row.last_used ?? row.created_at,
        is_current: mine,
        can_close: may_close && !mine && this.targetRank(row) <= rank,
      };
    });
    return {
      data,
      total,
      page,
      limit,
      may_close,
      location_source: this.source(places),
    };
  }

  async closeSession(actor: SecurityActor, id: number, client: ClientInfo) {
    const scope = await this.scopeOf(actor);
    const [row] = await this.findSessions(scope, {
      ...this.openSessionsWhere(scope),
      id,
    });
    if (!row) {
      throw new VendixHttpException(
        ErrorCodes.STORE_SECURITY_SESSION_NOT_FOUND_001,
        'Esta sesión ya no está abierta.',
      );
    }
    if (this.isProtected(row, actor)) {
      throw new VendixHttpException(
        ErrorCodes.STORE_SECURITY_CURRENT_SESSION_001,
        'Esta es tu sesión actual. Para salir usa «Cerrar sesión».',
      );
    }
    this.assertRank(actor, [row]);
    return this.close(actor, scope, [row], 0, 'session', client);
  }

  /** Todas las sesiones de una persona en esta tienda, menos la actual. */
  async closeUserSessions(
    actor: SecurityActor,
    userId: number,
    client: ClientInfo,
  ) {
    const scope = await this.scopeOf(actor);
    const rows = await this.findSessions(scope, {
      ...this.openSessionsWhere(scope),
      user_id: userId,
    });
    const targets = rows.filter((row) => !this.isProtected(row, actor));
    const connected = await this.connectedPeople(scope, userId);
    if (targets.length === 0 && connected.length === 0) {
      throw new VendixHttpException(
        ErrorCodes.STORE_SECURITY_SESSION_NOT_FOUND_001,
        'Esta persona no tiene otras sesiones abiertas.',
      );
    }
    this.assertRank(actor, [...targets, ...connected]);
    return this.close(actor, scope, targets, 0, 'person', client, connected);
  }

  /** Todas las de la tienda menos la actual; respeta a quien tiene más rango. */
  async closeOtherSessions(actor: SecurityActor, client: ClientInfo) {
    const scope = await this.scopeOf(actor);
    const rows = await this.findSessions(scope, this.openSessionsWhere(scope));
    const others = rows.filter((row) => !this.isProtected(row, actor));
    const rank = this.actorRank(actor);
    const targets = others.filter((row) => this.targetRank(row) <= rank);
    const people = await this.connectedPeople(scope);
    const connected = people.filter((row) => this.targetRank(row) <= rank);
    const result = await this.close(
      actor,
      scope,
      targets,
      others.length - targets.length,
      'all_others',
      client,
      connected,
    );
    return { ...result, still_connected: people.length - connected.length };
  }

  async accessAttempts(actor: SecurityActor, query: SecurityPageDto) {
    const scope = await this.scopeOf(actor);
    const { page, limit, skip } = this.pageOf(query);
    const where: Prisma.audit_logsWhereInput = {
      store_id: scope.storeId,
      // Solo personal: los clientes de la tienda en línea no salen aquí.
      users: { organization_id: scope.organizationId, ...vendixUserWhere() },
      OR: [
        { action: { in: ACCESS_ACTIONS } },
        {
          action: AuditAction.LOGIN_FAILED,
          metadata: { path: ['surface'], equals: 'panel' },
        },
      ],
    };
    const [total, rows] = await Promise.all([
      this.prisma.audit_logs.count({ where }),
      this.prisma.audit_logs.findMany({
        where,
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        skip,
        take: limit,
        select: {
          id: true,
          action: true,
          ip_address: true,
          user_agent: true,
          created_at: true,
          users: { select: PERSON_SELECT },
        },
      }),
    ]);
    const places = await this.placesOf(rows);
    const data = rows.map((row) => ({
      id: row.id,
      user_name: personName(row.users),
      action: row.action,
      device: describeDevice(row.user_agent),
      location: this.placeOf(places, row.ip_address),
      ip_address: row.ip_address,
      created_at: row.created_at,
    }));
    return {
      data,
      total,
      page,
      limit,
      location_source: this.source(places),
      lock_rule: {
        max_attempts: LOGIN_LOCK_MAX_ATTEMPTS,
        lock_minutes: Math.round(LOGIN_LOCK_MS / 60_000),
      },
    };
  }

  async auditTrail(actor: SecurityActor, query: QueryStoreAuditDto) {
    const scope = await this.scopeOf(actor);
    const { page, limit, skip } = this.pageOf(query);
    const created_at = await this.createdAtFilter(scope.storeId, query);
    const where = withVendixActor({
      store_id: scope.storeId,
      action: this.actionFilter(query.action),
      ...(query.user_id ? { user_id: query.user_id } : {}),
      ...(created_at ? { created_at } : {}),
    });
    const [total, rows] = await Promise.all([
      this.prisma.audit_logs.count({ where }),
      this.prisma.audit_logs.findMany({
        where,
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        skip,
        take: limit,
        // Sin `old_values`/`new_values`: pueden traer datos de clientes.
        select: {
          id: true,
          action: true,
          resource: true,
          resource_id: true,
          metadata: true,
          ip_address: true,
          created_at: true,
          users: {
            select: {
              ...PERSON_SELECT,
              user_roles: {
                where: { roles: { name: SUPER_ADMIN_ROLE } },
                select: { id: true },
              },
            },
          },
        },
      }),
    ]);
    const orderNumbers = await this.orderNumbersOf(scope, rows);
    const data = rows.map((row) => ({
      id: row.id,
      user_name: !row.users
        ? 'Sistema'
        : row.users.user_roles.length > 0
          ? 'Soporte Vendix'
          : personName(row.users),
      action: row.action,
      resource: row.resource,
      has_resource: row.resource_id !== null,
      order_number: orderNumbers.get(this.auditedOrderId(row) ?? 0) ?? null,
      detail:
        row.action === AuditAction.SESSION_CLOSED
          ? this.closedDetail(row.metadata)
          : row.action === 'MCP_CHANGE_APPROVED'
            ? this.aiChangeDetail(row.metadata)
            : null,
      ip_address: row.ip_address,
      created_at: row.created_at,
    }));
    return { data, total, page, limit };
  }

  private actionFilter(action?: string): Prisma.audit_logsWhereInput['action'] {
    if (!action) return { notIn: AUDIT_NOISE_ACTIONS };
    if (action === AuditAction.CUSTOM) {
      return { notIn: [...AUDIT_NOISE_ACTIONS, ...AUDIT_LISTED_ACTIONS] };
    }
    return action;
  }

  /**
   * Venta de una fila, solo si es segura. `resource_id` por sí solo no sirve:
   * las órdenes de compra (`store/orders/purchase-orders/:id`) y las
   * devoluciones también se guardan como `orders`, con su propio id.
   */
  private auditedOrderId(row: {
    resource: string;
    resource_id: number | null;
    metadata: Prisma.JsonValue;
  }): number | null {
    const { metadata } = row;
    if (
      (row.resource !== AuditResource.ORDERS &&
        row.resource !== AuditResource.PAYMENTS) ||
      !metadata ||
      typeof metadata !== 'object' ||
      Array.isArray(metadata)
    ) {
      return null;
    }
    // `store/orders/:orderId/flow/...`: aquí el id sí es el de la venta.
    if (metadata.method === 'FLOW') return row.resource_id;
    return typeof metadata.order_id === 'number' ? metadata.order_id : null;
  }

  /** Número de venta que conoce la persona, siempre de esta tienda. */
  private async orderNumbersOf(
    { storeId }: StoreScope,
    rows: Parameters<typeof this.auditedOrderId>[0][],
  ): Promise<Map<number, string>> {
    const ids = [
      ...new Set(
        rows
          .map((row) => this.auditedOrderId(row))
          .filter((id): id is number => id !== null),
      ),
    ];
    if (ids.length === 0) return new Map();
    const orders = await this.prisma.orders.findMany({
      where: { id: { in: ids }, store_id: storeId },
      select: { id: true, order_number: true },
    });
    return new Map(orders.map((order) => [order.id, order.order_number]));
  }

  /** Personal de la tienda, para el filtro de la auditoría. */
  async people(actor: SecurityActor) {
    const { storeId, organizationId } = await this.scopeOf(actor);
    const users = await this.prisma.users.findMany({
      where: storeStaffWhere(storeId, organizationId),
      orderBy: [{ first_name: 'asc' }, { last_name: 'asc' }],
      take: PEOPLE_LIMIT,
      select: PERSON_SELECT,
    });
    return users.map((user) => ({ id: user.id, name: personName(user) }));
  }

  /**
   * Lugar de cada IP con la base local que ya usa el correo de cuenta
   * bloqueada (QUI-1264): la IP no sale del servidor. Sin base, queda la IP.
   */
  private async placesOf(
    rows: { ip_address: string | null }[],
  ): Promise<Map<string, string>> {
    const ips = [...new Set(rows.map((row) => row.ip_address))];
    const places = new Map<string, string>();
    for (const ip of ips) {
      const place = ip ? await this.geoIp.describe(ip) : null;
      if (ip && place) places.set(ip, place.replace(/ \(aproximada\)$/, ''));
    }
    return places;
  }

  private placeOf(places: Map<string, string>, ip: string | null) {
    return (ip && places.get(ip)) || null;
  }

  /** La licencia de la base exige citarla donde se muestra un lugar. */
  private source(places: Map<string, string>) {
    return places.size > 0 ? GEOIP_ATTRIBUTION : null;
  }

  private async scopeOf(actor: SecurityActor): Promise<StoreScope> {
    const store = actor.store_id
      ? await this.prisma.stores.findUnique({
          where: { id: actor.store_id },
          select: { id: true, organization_id: true },
        })
      : null;
    if (!store) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return { storeId: store.id, organizationId: store.organization_id };
  }

  private pageOf(query: SecurityPageDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    return { page, limit, skip: (page - 1) * limit };
  }

  /**
   * Sesiones abiertas EN esta tienda. Las que la misma persona tiene en otra
   * tienda llevan otro `store_id` y nunca entran. Soporte de Vendix tampoco.
   */
  private openSessionsWhere({ storeId, organizationId }: StoreScope) {
    return {
      store_id: storeId,
      app_type: { in: STAFF_SESSION_APP_TYPES },
      revoked: false,
      expires_at: { gt: new Date() },
      users: {
        organization_id: organizationId,
        user_roles: { none: { roles: { name: SUPER_ADMIN_ROLE } } },
      },
    } satisfies Prisma.refresh_tokensWhereInput;
  }

  private findSessions(
    { storeId }: StoreScope,
    where: Prisma.refresh_tokensWhereInput,
    page: { skip?: number; take?: number } = {},
  ) {
    return this.prisma.refresh_tokens.findMany({
      where,
      orderBy: [{ last_used: { sort: 'desc', nulls: 'last' } }, { id: 'desc' }],
      ...page,
      // `session_key` solo se compara aquí; ni ella ni el token salen.
      select: {
        id: true,
        user_id: true,
        user_agent: true,
        ip_address: true,
        last_used: true,
        created_at: true,
        session_key: true,
        users: { select: this.personWithRoles(storeId) },
      },
    });
  }

  /** Personas con una conexión de IA activa en esta tienda, con sus roles aquí. */
  private async connectedPeople({ storeId }: StoreScope, userId?: number) {
    const rows = await this.prisma.store_api_keys.findMany({
      where: {
        ...MCP_KEYS_WHERE,
        store_id: storeId,
        revoked_at: null,
        OR: [{ expires_at: null }, { expires_at: { gt: new Date() } }],
        ...(userId === undefined ? {} : { acting_user_id: userId }),
      },
      distinct: ['acting_user_id'],
      select: {
        acting_user_id: true,
        acting_user: { select: this.personWithRoles(storeId) },
      },
    });
    return rows.map((row) => ({
      user_id: row.acting_user_id,
      users: row.acting_user,
    }));
  }

  /** Con los roles que valen en esta tienda: los de otras no se exponen. */
  private personWithRoles(storeId: number) {
    return {
      ...PERSON_SELECT,
      user_roles: {
        where: { OR: [{ store_id: null }, { store_id: storeId }] },
        select: { roles: { select: { name: true, organization_id: true } } },
      },
    } satisfies Prisma.usersSelect;
  }

  /**
   * La sesión desde la que se hace la petición. Un token sin `session_key` no
   * dice cuál es, así que se protegen todas las de la persona.
   */
  private isProtected(
    row: { user_id: number | null; session_key: string | null },
    actor: SecurityActor,
  ): boolean {
    if (row.user_id !== actor.id) return false;
    return !actor.session_key || row.session_key === actor.session_key;
  }

  private roleNames(row: {
    users: { user_roles: { roles: RankedRole | null }[] } | null;
  }): string[] {
    const names = (row.users?.user_roles ?? [])
      .map(({ roles }) => roles?.name)
      .filter((name): name is string => !!name && name !== CUSTOMER_ROLE_NAME);
    return [...new Set(names)];
  }

  /** Por nombre: un rol llamado como el del dueño queda protegido igual. */
  private targetRank(row: Parameters<typeof this.roleNames>[0]): number {
    return Math.max(0, ...this.roleNames(row).map((n) => ROLE_RANK[n] ?? 0));
  }

  /** Solo roles de sistema: un rol propio llamado «owner» no da rango. */
  private actorRank(actor: SecurityActor): number {
    return Math.max(
      0,
      ...(actor.user_roles ?? []).map(({ roles }) =>
        roles && roles.organization_id === null
          ? (ROLE_RANK[roles.name] ?? 0)
          : 0,
      ),
    );
  }

  private assertRank(
    actor: SecurityActor,
    rows: Parameters<typeof this.roleNames>[0][],
  ): void {
    const rank = this.actorRank(actor);
    if (rows.some((row) => this.targetRank(row) > rank)) {
      throw new VendixHttpException(
        ErrorCodes.STORE_SECURITY_RANK_001,
        'No puedes cerrar la sesión de alguien con un rol superior al tuyo.',
      );
    }
  }

  private async close(
    actor: SecurityActor,
    scope: StoreScope,
    rows: Awaited<ReturnType<typeof this.findSessions>>,
    skipped: number,
    kind: 'session' | 'person' | 'all_others',
    client: ClientInfo,
    connected: Awaited<ReturnType<typeof this.connectedPeople>> = [],
  ): Promise<CloseSessionsResult> {
    const people = [...rows, ...connected];
    if (people.length === 0) return { closed: 0, skipped, disconnected: 0 };
    const { count } = rows.length
      ? await this.prisma.refresh_tokens.updateMany({
          where: {
            id: { in: rows.map((row) => row.id) },
            store_id: scope.storeId,
            app_type: { in: STAFF_SESSION_APP_TYPES },
            revoked: false,
          },
          data: {
            revoked: true,
            revoked_at: new Date(),
            revoked_reason: SESSION_CLOSED_FROM_SECURITY_REASON,
          },
        })
      : { count: 0 };
    // Cerrar todo lo de una persona alcanza también sus conexiones de IA en
    // esta tienda, tenga o no sesiones abiertas; cerrar una sola sesión, no.
    let disconnected = 0;
    if (kind !== 'session') {
      for (const userId of new Set(people.map((row) => row.user_id))) {
        if (userId !== null) {
          const revoked = await revokeMcpKeysOfUser(this.prisma, userId, {
            store_id: scope.storeId,
          });
          disconnected += revoked.count;
        }
      }
    }
    if (count > 0 || disconnected > 0) {
      const single = kind !== 'all_others';
      await this.audit.log({
        userId: actor.id,
        storeId: scope.storeId,
        organizationId: scope.organizationId,
        action: AuditAction.SESSION_CLOSED,
        resource: AuditResource.AUTH,
        metadata: {
          kind,
          closed: count,
          ...(disconnected ? { disconnected } : {}),
          target_user_ids: [...new Set(people.map((row) => row.user_id))],
          ...(single ? { target_name: personName(people[0].users) } : {}),
        },
        ipAddress: client.ip_address,
        userAgent: client.user_agent,
      });
    }
    return { closed: count, skipped, disconnected };
  }

  private closedDetail(metadata: Prisma.JsonValue): string | null {
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
      return null;
    }
    if (typeof metadata.target_name === 'string') return metadata.target_name;
    if (metadata.closed === 0 && typeof metadata.disconnected === 'number') {
      return `${metadata.disconnected} ${metadata.disconnected === 1 ? 'conexión' : 'conexiones'} de inteligencia artificial`;
    }
    return typeof metadata.closed === 'number'
      ? `${metadata.closed} ${metadata.closed === 1 ? 'sesión' : 'sesiones'}`
      : null;
  }

  /** Desde qué conexión de IA vino el cambio y si quedó. */
  private aiChangeDetail(metadata: Prisma.JsonValue): string | null {
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
      return null;
    }
    const { connection_name, status } = metadata;
    if (typeof connection_name !== 'string') return null;
    const result =
      status === 'applied'
        ? 'Aplicado'
        : status === 'unknown'
          ? 'Por revisar'
          : 'No se aplicó';
    return `${connection_name} · ${result}`;
  }

  /** Días completos en la zona horaria de la tienda; un extremo puede faltar. */
  private async createdAtFilter(
    storeId: number,
    { date_from, date_to }: QueryStoreAuditDto,
  ): Promise<Prisma.DateTimeFilter | null> {
    const from = date_from ?? date_to;
    const to = date_to ?? date_from;
    if (!from || !to) return null;
    const tz = await resolveStoreTimezoneOrDefault(
      this.prisma as unknown as Parameters<
        typeof resolveStoreTimezoneOrDefault
      >[0],
      storeId,
    );
    const { startDate, endDate } = resolveLocalDateRange(
      { date_from: from, date_to: to },
      tz,
    );
    return {
      ...(date_from ? { gte: startDate } : {}),
      ...(date_to ? { lte: endDate } : {}),
    };
  }
}
