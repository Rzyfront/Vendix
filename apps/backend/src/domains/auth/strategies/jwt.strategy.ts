import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { loadSessionAccess } from '@common/utils/user-store-permissions.util';
import { rememberSessionStoreIndustries } from '@common/access/session-store-industries';
import {
  checkStoreAdminSession,
  isClosedFromSecurity,
  sessionIdleMinutes,
  STORE_ADMIN_APP_TYPE,
} from '../services/concurrent-sessions.service';

// Domain scope claim — alineado con user_settings.app_type (app_type_enum).
// Mantener este union manualmente sincronizado con prisma/schema.prisma → enum app_type_enum.
// Único campo usado por DomainScopeGuard para autorizar /store/* vs /organization/*.
export type JwtAppType =
  | 'VENDIX_LANDING'
  | 'VENDIX_ADMIN'
  | 'ORG_LANDING'
  | 'ORG_ADMIN'
  | 'STORE_LANDING'
  | 'STORE_ADMIN'
  | 'STORE_ECOMMERCE'
  | 'STORE_DELIVERY'
  | 'API_PARTNER_ADMIN';

export interface JwtPayload {
  sub: number; // user id
  organization_id: number; // ✅ Scope de organización del token
  store_id?: number | null; // ✅ Scope de tienda del token (opcional)
  app_type: JwtAppType; // ✅ Scope de dominio del token (DomainScopeGuard)
  sid?: string; // QUI-1093: llave de la sesión del dispositivo (refresh_tokens.session_key)
}

/**
 * Staff apps besides STORE_ADMIN whose session Seguridad can close: the store's
 * (QUI-1228) or the person's own «Mi perfil › Seguridad» (QUI-1394).
 */
const CLOSABLE_STAFF_APP_TYPES: readonly JwtAppType[] = [
  'STORE_DELIVERY',
  'ORG_ADMIN',
  'VENDIX_ADMIN',
  'API_PARTNER_ADMIN',
];

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    private configService: ConfigService,
    private prismaService: GlobalPrismaService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromExtractors([
        ExtractJwt.fromAuthHeaderAsBearerToken(),
        // QUI-1040: El frontend web ya usa `?stream_ticket=` efímero de un solo uso
        // (ver StreamTicketMiddleware). Se mantiene `?token=` temporalmente solo por
        // compatibilidad con la app móvil (apps/mobile) hasta que migre.
        // Nota: `ecommerce/tables` lee su token de mesa QR aparte vía `@Query('token')`.
        ExtractJwt.fromUrlQueryParameter('token'),
      ]),
      ignoreExpiration: false,
      secretOrKey:
        configService.get<string>('JWT_SECRET') || 'fallback-secret-key',
    });
  }
  async validate(payload: JwtPayload) {
    try {
      const userId = parseInt(payload.sub.toString());

      // QUI-72 — Los roles de la SESIÓN se resuelven contra la tienda activa del
      // token, no contra todas las asignaciones del usuario. `store_id` NULL en
      // `user_roles` = asignación org-wide (vale en todas las tiendas); con valor
      // = vale SÓLO en esa tienda. Un token sin `store_id` (ORG_ADMIN,
      // VENDIX_ADMIN) resuelve únicamente las org-wide — fail-closed: nunca
      // "todas las tiendas".
      //
      // Éste es EL punto de verdad: PermissionsGuard, RolesGuard,
      // RequestContextInterceptor y AccessValidationService consumen lo que
      // devuelve este método, así que scopear aquí scopea toda la request.
      //
      // QUI-1396 — esto corre en TODAS las peticiones: las cuatro lecturas van
      // juntas en vez de una detrás de otra. Se leen siempre de la base: quitar
      // un permiso o cerrar una sesión vale en la siguiente petición.
      const [user, access, sessionOpen, store] = await Promise.all([
        this.prismaService.users.findUnique({
          where: { id: userId },
          select: {
            id: true,
            email: true,
            first_name: true,
            last_name: true,
            organization_id: true,
            locked_until: true,
          },
        }),
        loadSessionAccess(this.prismaService, userId, payload.store_id ?? null),
        this.isSessionOpen(payload),
        // Buscar store si hay store_id en el token
        payload.store_id
          ? this.prismaService.stores.findUnique({
              where: { id: payload.store_id },
              select: {
                id: true,
                name: true,
                slug: true,
                logo_url: true,
                store_type: true,
                industries: true,
              },
            })
          : null,
      ]);

      if (!user) {
        throw new UnauthorizedException(
          'Usuario no encontrado en base de datos',
        );
      }

      if (!sessionOpen) {
        throw new UnauthorizedException('Sesión cerrada');
      }

      // if (!user.email_verified) {
      //   throw new UnauthorizedException('Email no verificado');
      // }

      if (user.locked_until && user.locked_until > new Date()) {
        throw new UnauthorizedException('Cuenta bloqueada temporalmente');
      }

      // 🔒 VALIDACIÓN DE ORGANIZACIÓN: Asegurar que el organization_id del token
      // corresponde al usuario (incluso para super_admin para consistencia)
      if (Number(payload.organization_id) !== user.organization_id) {
        throw new UnauthorizedException(
          'Token scope inválido: organización no corresponde al usuario',
        );
      }

      // ✅ Retornamos el usuario con scope del TOKEN (no de la BD)
      // Esto permite tener diferentes scopes por sesión/token
      const sessionUser = {
        id: user.id,
        email: user.email,
        first_name: user.first_name,
        last_name: user.last_name,
        fullName: `${user.first_name} ${user.last_name}`,
        organization_id: payload.organization_id, // ✅ Del TOKEN - Corregido
        store_id: payload.store_id || null, // ✅ Del TOKEN - Corregido
        app_type: payload.app_type, // ✅ Del TOKEN — DomainScopeGuard
        session_key: payload.sid ?? null, // QUI-1093: sesión del dispositivo
        // ✅ Objeto store con logo_url para el sidebar
        stores: store && {
          id: store.id,
          name: store.name,
          slug: store.slug,
          logo_url: store.logo_url,
          store_type: store.store_type,
        },
        user_roles: access.userRoles, // ✅ Mantener para el middleware — ya scopeado a la tienda activa
        roles: access.userRoles.map((ur) => ur.roles?.name || ''),
        permissions: access.permissions,
      };
      if (store) {
        rememberSessionStoreIndustries(sessionUser, store.id, store.industries);
      }
      return sessionUser;
    } catch (error) {
      throw new UnauthorizedException('Token inválido o expirado');
    }
  }

  /** ¿La sesión del dispositivo de este token sigue abierta? */
  private async isSessionOpen(payload: JwtPayload): Promise<boolean> {
    if (!payload.sid) return true;
    // QUI-1093 — sesión de la app de administración de la tienda: si el
    // owner la cerró para entrar (tope de sesiones del plan) cae en esta
    // misma petición; si quedó inactiva deja de valer hasta renovarse por
    // `auth/refresh`, donde se vuelve a validar el tope.
    if (payload.app_type === STORE_ADMIN_APP_TYPE) {
      const session = await checkStoreAdminSession(
        this.prismaService,
        payload.sid,
        sessionIdleMinutes(process.env.SESSION_IDLE_RELEASE_MINUTES),
      );
      return session === 'ok';
    }
    // QUI-1228 — cerrada desde Seguridad: cae ya, sin esperar a que venza
    // el token. El del panel de organización cuenta porque el equipo pudo
    // entrar por ahí antes de abrir la tienda con la misma sesión.
    if (CLOSABLE_STAFF_APP_TYPES.includes(payload.app_type)) {
      return !(await isClosedFromSecurity(this.prismaService, payload.sid));
    }
    return true;
  }
}
