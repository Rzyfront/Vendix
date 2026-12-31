import { Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { VendixHttpException, ErrorCodes } from '../../../common/errors';
import {
  PLAN_RANK_SELECT,
  rewardPlanInForce,
} from '../../store/subscriptions/types/reward-plan';

const PLAN_SESSION_SELECT = {
  code: true,
  is_default: true,
  max_concurrent_sessions: true,
} as const;

/**
 * QUI-1093 — concurrent store-administration sessions capped by the plan.
 *
 * A session is one device: one `refresh_tokens` row. The row records the store
 * and app it is open in (`store_id`, `app_type`) and an opaque `session_key`
 * that every JWT of that device carries as `sid`.
 *
 * What counts against `subscription_plans.max_concurrent_sessions` of a store:
 *   - rows with `app_type = 'STORE_ADMIN'` and that `store_id` (the store
 *     administration app only: e-commerce customers, public pages and the
 *     organization panel never count),
 *   - not revoked, not expired, and used within the idle window
 *     (`last_used >= now - idle`): an idle or expired session frees its seat,
 *   - of users that belong to the store's organization and are not
 *     `super_admin`: Vendix super admins and support never count.
 *
 * NULL limit = unlimited. The cap is enforced on login, on the switch from
 * the organization panel to the store, and on every refresh.
 */

export const STORE_ADMIN_APP_TYPE = 'STORE_ADMIN';

/** `refresh_tokens.revoked_reason` of a session closed by the owner. */
export const SESSION_CLOSED_BY_OWNER_REASON = 'closed_by_owner';

/**
 * `refresh_tokens.revoked_reason` of a session that lost its seat on refresh
 * because the store has more sessions than the cap (plan lowered, sessions
 * opened before the cap). Revoking it frees the seat right away.
 */
export const SESSION_LIMIT_REASON = 'session_limit';

/**
 * `refresh_tokens.revoked_reason` of a session row saved by a login that then
 * failed before handing out its tokens: nobody holds it, so it must not keep
 * a seat.
 */
export const SESSION_LOGIN_FAILED_REASON = 'login_failed';

/**
 * QUI-1228: `refresh_tokens.revoked_reason` of a session closed from the
 * store's Seguridad screen. Unlike the other reasons it ends every staff
 * token of the device at once, not only the STORE_ADMIN one.
 */
export const SESSION_CLOSED_FROM_SECURITY_REASON = 'closed_from_security';

/** Revocation reasons the client must explain to the person. */
export type SessionEndReason =
  | typeof SESSION_CLOSED_BY_OWNER_REASON
  | typeof SESSION_CLOSED_FROM_SECURITY_REASON
  | typeof SESSION_LIMIT_REASON;

/**
 * Minutes without activity after which a session stops counting. It is longer
 * than the access token (1h, renewed 5 min before it expires by the web app),
 * so an open tab keeps its seat while a closed browser frees it.
 *
 * Overridable with `SESSION_IDLE_RELEASE_MINUTES`. That value MUST stay greater
 * than the access-token lifetime (`JWT_EXPIRES_IN`): otherwise an open tab
 * goes idle before it renews its token, `JwtStrategy` rejects it as idle and
 * every store (capped or not) is forced into extra refreshes.
 */
export const DEFAULT_SESSION_IDLE_MINUTES = 90;

/** How often a request refreshes `last_used` of its session. */
const LAST_USED_TOUCH_INTERVAL_MS = 60 * 1000;

const EXEMPT_ROLE_NAMES = ['super_admin'];
const OWNER_ROLE_NAME = 'owner';

export interface ActiveStoreSession {
  id: number;
  user_id: number | null;
  user_name: string;
  user_email: string | null;
  device: string;
  ip_address: string | null;
  last_activity: Date | null;
}

/**
 * Client the session queries run on: the global Prisma service or the
 * transaction of `withStoreLock`.
 */
export type SessionsDb = Pick<GlobalPrismaService, 'refresh_tokens'>;

export interface SessionActor {
  userId: number;
  /** `users.organization_id` of the person opening the session. */
  organizationId: number;
  /** Role names of the person (org-wide and store assignments). */
  roleNames: string[];
}

export type StoreAdminSessionCheck = 'ok' | 'closed' | 'idle';

export function idleCutoff(now: Date, idleMinutes: number): Date {
  return new Date(now.getTime() - idleMinutes * 60 * 1000);
}

export function sessionIdleMinutes(raw: unknown): number {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0
    ? value
    : DEFAULT_SESSION_IDLE_MINUTES;
}

/** Short human label of the device from its user agent ("Chrome · Windows"). */
export function describeDevice(userAgent: string | null | undefined): string {
  const ua = userAgent || '';
  if (!ua) return 'Equipo desconocido';
  let browser = 'Navegador';
  if (ua.includes('Edg/') || ua.includes('Edge')) browser = 'Edge';
  else if (ua.includes('OPR/') || ua.includes('Opera')) browser = 'Opera';
  else if (ua.includes('Firefox')) browser = 'Firefox';
  else if (ua.includes('Chrome')) browser = 'Chrome';
  else if (ua.includes('Safari')) browser = 'Safari';
  else if (/dart|okhttp|expo|reactnative/i.test(ua)) browser = 'App móvil';
  let os = '';
  if (ua.includes('Windows')) os = 'Windows';
  else if (ua.includes('Android')) os = 'Android';
  else if (ua.includes('iPhone') || ua.includes('iPad')) os = 'iOS';
  else if (ua.includes('Mac OS X')) os = 'macOS';
  else if (ua.includes('Linux')) os = 'Linux';
  return os ? `${browser} · ${os}` : browser;
}

/**
 * Per-request check of a STORE_ADMIN access token that carries `sid`
 * (called by `JwtStrategy`). `closed`: the owner closed it, reject now.
 * `idle`: it stopped counting, reject so the client renews it through
 * `auth/refresh`, where the cap is checked again. `ok` touches `last_used`
 * at most once a minute. A missing row is `ok`: logout, password change and
 * other flows keep their previous behavior (they expire with the token).
 */
export async function checkStoreAdminSession(
  prisma: Pick<GlobalPrismaService, 'refresh_tokens'>,
  sessionKey: string,
  idleMinutes: number,
  now: Date = new Date(),
): Promise<StoreAdminSessionCheck> {
  const row = await prisma.refresh_tokens.findUnique({
    where: { session_key: sessionKey },
    select: { id: true, revoked: true, revoked_reason: true, last_used: true },
  });
  if (!row) return 'ok';
  if (
    row.revoked &&
    (row.revoked_reason === SESSION_CLOSED_BY_OWNER_REASON ||
      row.revoked_reason === SESSION_CLOSED_FROM_SECURITY_REASON ||
      row.revoked_reason === SESSION_LIMIT_REASON)
  ) {
    return 'closed';
  }
  if (row.revoked) return 'ok';
  if (row.last_used && row.last_used < idleCutoff(now, idleMinutes)) {
    return 'idle';
  }
  if (
    !row.last_used ||
    now.getTime() - row.last_used.getTime() > LAST_USED_TOUCH_INTERVAL_MS
  ) {
    // Una pantalla abre decenas de peticiones a la vez con la misma sesión. La
    // condición hace que solo la primera escriba; las demás no tocan la fila.
    await prisma.refresh_tokens
      .updateMany({
        where: {
          id: row.id,
          OR: [
            { last_used: null },
            {
              last_used: {
                lt: new Date(now.getTime() - LAST_USED_TOUCH_INTERVAL_MS),
              },
            },
          ],
        },
        data: { last_used: now },
      })
      .catch(() => undefined);
  }
  return 'ok';
}

/**
 * QUI-1228: was the device session of a staff token outside STORE_ADMIN
 * (delivery app, organization panel) closed from Seguridad? Read only: those
 * apps have no cap nor idle window, so nothing else ends their tokens here.
 */
export async function isClosedFromSecurity(
  prisma: Pick<GlobalPrismaService, 'refresh_tokens'>,
  sessionKey: string,
): Promise<boolean> {
  const row = await prisma.refresh_tokens.findUnique({
    where: { session_key: sessionKey },
    select: { revoked: true, revoked_reason: true },
  });
  return (
    !!row?.revoked && row.revoked_reason === SESSION_CLOSED_FROM_SECURITY_REASON
  );
}

@Injectable()
export class ConcurrentSessionsService {
  constructor(private readonly prisma: GlobalPrismaService) {}

  newSessionKey(): string {
    return randomUUID();
  }

  get idleMinutes(): number {
    return sessionIdleMinutes(process.env.SESSION_IDLE_RELEASE_MINUTES);
  }

  /**
   * Runs `fn` in a transaction holding a per-store advisory lock, so the
   * count of active sessions and the write of the session row (login, switch,
   * refresh) are serialized per store: two simultaneous logins with cap 1 can
   * no longer both pass. The lock is released with the transaction.
   */
  async withStoreLock<T>(
    storeId: number,
    fn: (tx: SessionsDb) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(async (tx: any) => {
      await tx.$executeRawUnsafe(
        'SELECT pg_advisory_xact_lock(hashtext($1))',
        `store_admin_sessions:${storeId}`,
      );
      return fn(tx as SessionsDb);
    });
  }

  /**
   * Cap of the plan in force of a store (trial: `plan`; otherwise
   * `paid_plan`, same rule as `SubscriptionResolverService`) and the store's
   * organization. `limit = null` = unlimited.
   */
  async storeLimit(
    storeId: number,
  ): Promise<{ limit: number | null; organizationId: number | null }> {
    const [store, sub] = await Promise.all([
      this.prisma.stores.findUnique({
        where: { id: storeId },
        select: { organization_id: true },
      }),
      this.prisma.store_subscriptions.findUnique({
        where: { store_id: storeId },
        select: {
          state: true,
          plan: { select: PLAN_SESSION_SELECT },
          paid_plan: { select: { ...PLAN_SESSION_SELECT, ...PLAN_RANK_SELECT } },
          reward_plan_until: true,
          reward_plan: { select: { ...PLAN_SESSION_SELECT, ...PLAN_RANK_SELECT } },
        },
      }),
    ]);
    // A trial keeps its own session limit (it does NOT reflect Impulsa:
    // the trial mirror covers AI only; release #1519 P0-1).
    const plan = sub
      ? (rewardPlanInForce(sub) ?? (sub.state === 'trial' ? sub.plan : sub.paid_plan))
      : null;
    const raw = plan?.max_concurrent_sessions ?? null;
    return {
      limit: raw && raw > 0 ? raw : null,
      organizationId: store?.organization_id ?? null,
    };
  }

  /** Super admins and people outside the store's organization never count. */
  isExempt(actor: SessionActor, storeOrganizationId: number | null): boolean {
    if (actor.roleNames.some((name) => EXEMPT_ROLE_NAMES.includes(name))) {
      return true;
    }
    return (
      storeOrganizationId !== null &&
      actor.organizationId !== storeOrganizationId
    );
  }

  /** Filter of the sessions that count against the cap of the store. */
  private activeWhere(
    storeId: number,
    storeOrganizationId: number,
    excludeIds: number[],
    now: Date,
  ) {
    return {
      store_id: storeId,
      app_type: STORE_ADMIN_APP_TYPE,
      revoked: false,
      expires_at: { gt: now },
      last_used: { gte: idleCutoff(now, this.idleMinutes) },
      ...(excludeIds.length ? { id: { notIn: excludeIds } } : {}),
      users: {
        organization_id: storeOrganizationId,
        user_roles: {
          none: { roles: { name: { in: EXEMPT_ROLE_NAMES } } },
        },
      },
    };
  }

  /** Sessions that count against the cap of the store, newest activity first. */
  async activeSessions(
    storeId: number,
    storeOrganizationId: number,
    excludeIds: number[] = [],
    now: Date = new Date(),
    db: SessionsDb = this.prisma,
  ): Promise<ActiveStoreSession[]> {
    const rows = await db.refresh_tokens.findMany({
      where: this.activeWhere(storeId, storeOrganizationId, excludeIds, now),
      orderBy: { last_used: 'desc' },
      select: {
        id: true,
        user_id: true,
        user_agent: true,
        ip_address: true,
        last_used: true,
        users: {
          select: { first_name: true, last_name: true, email: true },
        },
      },
    });
    return rows.map((row) => ({
      id: row.id,
      user_id: row.user_id,
      user_name:
        [row.users?.first_name, row.users?.last_name]
          .filter(Boolean)
          .join(' ')
          .trim() ||
        row.users?.email ||
        'Usuario',
      user_email: row.users?.email ?? null,
      device: describeDevice(row.user_agent),
      ip_address: row.ip_address,
      last_activity: row.last_used,
    }));
  }

  /**
   * Gate of a NEW store-administration session (login or switch to the
   * store). Below the cap it passes. At the cap a non-owner is blocked
   * (`AUTH_SESSION_LIMIT_001`); the owner gets the list of active sessions
   * (`AUTH_SESSION_LIMIT_OWNER_001`) and passes once `closeSessionIds`
   * frees enough seats: those sessions are revoked on the spot.
   *
   * `currentSessionKey`: the device's own session (switch reuses it), which
   * never competes with itself.
   */
  async assertCanOpen(params: {
    actor: SessionActor;
    storeId: number;
    closeSessionIds?: number[];
    currentSessionKey?: string | null;
    /** Transaction of `withStoreLock`; the global client otherwise. */
    db?: SessionsDb;
  }): Promise<{ closed: number[] }> {
    const { actor, storeId } = params;
    const db = params.db ?? this.prisma;
    const { limit, organizationId } = await this.storeLimit(storeId);
    if (limit === null || organizationId === null) return { closed: [] };
    if (this.isExempt(actor, organizationId)) return { closed: [] };

    const exclude: number[] = [];
    if (params.currentSessionKey) {
      const own = await db.refresh_tokens.findUnique({
        where: { session_key: params.currentSessionKey },
        select: { id: true, user_id: true },
      });
      if (own && own.user_id === actor.userId) exclude.push(own.id);
    }

    const active = await this.activeSessions(
      storeId,
      organizationId,
      exclude,
      new Date(),
      db,
    );
    if (active.length < limit) return { closed: [] };

    if (!actor.roleNames.includes(OWNER_ROLE_NAME)) {
      throw new VendixHttpException(
        ErrorCodes.AUTH_SESSION_LIMIT_001,
        this.limitMessage(active.length, limit),
        { limit, active_count: active.length },
      );
    }

    const activeIds = new Set(active.map((session) => session.id));
    const toClose = [...new Set(params.closeSessionIds ?? [])].filter((id) =>
      activeIds.has(id),
    );
    if (toClose.length > 0 && active.length - toClose.length < limit) {
      await db.refresh_tokens.updateMany({
        where: { id: { in: toClose }, revoked: false },
        data: {
          revoked: true,
          revoked_at: new Date(),
          revoked_reason: SESSION_CLOSED_BY_OWNER_REASON,
        },
      });
      return { closed: toClose };
    }

    throw new VendixHttpException(
      ErrorCodes.AUTH_SESSION_LIMIT_OWNER_001,
      this.ownerMessage(active.length, limit),
      {
        limit,
        active_count: active.length,
        sessions_to_close: active.length - limit + 1,
        sessions: active,
      },
    );
  }

  /**
   * Gate of a refresh. The store keeps its `limit` OLDEST active sessions
   * (`created_at`, tie on `id`): a session among them is renewed, any other
   * one loses its seat. The rejected row is revoked (`session_limit`) so it
   * stops counting at once and no phantom seat is left: with 3 sessions and
   * cap 1 the oldest survives and the other two leave, instead of all three.
   * A session that comes back from idle (not counting any more) only gets a
   * seat if one is free. Runs under the per-store lock (`withStoreLock`).
   * A kept session is stamped (`last_used`, `store_id`, `app_type`) BEFORE the
   * lock is released, so a login that waits on the lock already counts it and
   * cannot take the same seat.
   */
  async assertCanKeep(params: {
    actor: SessionActor;
    storeId: number;
    sessionId: number;
  }): Promise<void> {
    const { limit, organizationId } = await this.storeLimit(params.storeId);
    if (limit === null || organizationId === null) return;
    if (this.isExempt(params.actor, organizationId)) return;

    await this.withStoreLock(params.storeId, async (db) => {
      const now = new Date();
      const rows: { id: number; created_at: Date | null }[] =
        await db.refresh_tokens.findMany({
          where: this.activeWhere(params.storeId, organizationId, [], now),
          orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
          select: { id: true, created_at: true },
        });
      const ranked = [...rows].sort(compareSeniority);
      const position = ranked.findIndex((row) => row.id === params.sessionId);
      const othersCount = ranked.length - (position === -1 ? 0 : 1);
      const keeps =
        position === -1 ? ranked.length < limit : position < limit;
      if (keeps) {
        await db.refresh_tokens.update({
          where: { id: params.sessionId },
          data: {
            last_used: now,
            store_id: params.storeId,
            app_type: STORE_ADMIN_APP_TYPE,
          },
        });
        return;
      }

      await db.refresh_tokens.updateMany({
        where: { id: params.sessionId, revoked: false },
        data: {
          revoked: true,
          revoked_at: now,
          revoked_reason: SESSION_LIMIT_REASON,
        },
      });
      throw new VendixHttpException(
        ErrorCodes.AUTH_SESSION_LIMIT_001,
        this.limitMessage(othersCount, limit),
        { limit, active_count: othersCount },
      );
    });
  }

  /**
   * Revokes the session row of a login that failed after saving it (under the
   * store lock) but before returning its tokens, so it does not hold a seat
   * until it goes idle. Idempotent: no row or an already revoked one is a no-op.
   */
  async releaseFailedLogin(sessionKey: string): Promise<void> {
    await this.prisma.refresh_tokens.updateMany({
      where: { session_key: sessionKey, revoked: false },
      data: {
        revoked: true,
        revoked_at: new Date(),
        revoked_reason: SESSION_LOGIN_FAILED_REASON,
      },
    });
  }

  /**
   * Why the session of `sessionKey` was ended by the cap, if it was: closed
   * by the owner or dropped on refresh because the store was over the cap.
   */
  async endReason(
    sessionKey: string | null | undefined,
  ): Promise<SessionEndReason | null> {
    if (!sessionKey) return null;
    const row = await this.prisma.refresh_tokens.findUnique({
      where: { session_key: sessionKey },
      select: { revoked: true, revoked_reason: true },
    });
    if (!row?.revoked) return null;
    if (row.revoked_reason === SESSION_CLOSED_BY_OWNER_REASON) {
      return SESSION_CLOSED_BY_OWNER_REASON;
    }
    if (row.revoked_reason === SESSION_CLOSED_FROM_SECURITY_REASON) {
      return SESSION_CLOSED_FROM_SECURITY_REASON;
    }
    if (row.revoked_reason === SESSION_LIMIT_REASON) return SESSION_LIMIT_REASON;
    return null;
  }

  /** Message of a session dropped on refresh because the store is over the cap. */
  limitDroppedMessage(): string {
    return 'Tu sesión se cerró porque la tienda superó el límite de usuarios conectados a la vez de su plan. Pide al dueño de la tienda que libere un cupo o intenta más tarde.';
  }

  private limitMessage(active: number, limit: number): string {
    return `Ya hay ${active} ${active === 1 ? 'sesión activa' : 'sesiones activas'} en esta tienda y el límite de tu plan es ${limit}. Pide al dueño de la tienda que cierre una sesión o intenta más tarde: una sesión sin actividad (por ejemplo, un navegador cerrado sin cerrar sesión) libera su cupo a los ${this.idleMinutes} minutos.`;
  }

  private ownerMessage(active: number, limit: number): string {
    return active === 1
      ? `Ya hay una sesión activa y el límite de tu plan es ${limit}. ¿Quieres cerrarla para entrar?`
      : `Ya hay ${active} sesiones activas y el límite de tu plan es ${limit}. ¿Quieres cerrar una para entrar?`;
  }
}

/** Older first (`created_at`, rows without date last), tie on `id`. */
function compareSeniority(
  a: { id: number; created_at: Date | null },
  b: { id: number; created_at: Date | null },
): number {
  const at = a.created_at ? a.created_at.getTime() : Number.MAX_SAFE_INTEGER;
  const bt = b.created_at ? b.created_at.getTime() : Number.MAX_SAFE_INTEGER;
  return at !== bt ? at - bt : a.id - b.id;
}
