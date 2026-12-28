import {
  Injectable,
  UnauthorizedException,
  BadRequestException,
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import { DefaultPanelUIService } from '../../common/services/default-panel-ui.service';
import { mergeUserConfigPanelUi } from '../../common/utils/panel-ui-merge.util';
import { S3Service } from '@common/services/s3.service';
import {
  AuditService,
  AuditAction,
  AuditResource,
} from '../../common/audit/audit.service';
import { mergeStoreSettingsWithDefaults } from '../store/settings/defaults/default-store-settings';
import {
  getRefreshTokenHmacSecret,
  hmacSha256,
} from './constants/token.constants';
import { STORE_AUTH_DOMAINS_INCLUDE } from './constants/store-public-domains.constants';
import { buildActiveUserRolesWhere } from '@common/utils/role-scope.util';
import { omitSensitiveUserFields } from '@common/utils/safe-user-select.util';
import { signUserAvatar } from './helpers/sign-user-avatar.helper';
import { isSessionBlockedState } from './constants/account-state.constants';
import { VendixHttpException, ErrorCodes } from '../../common/errors';
import {
  API_PARTNER_APP_ONLY_MESSAGE,
  API_PARTNER_APP_TYPE,
  API_PARTNER_BLOCKED_APP_TYPES,
  API_PARTNER_STORE_BLOCKED_MESSAGE,
  isApiPartnerOrg,
} from './helpers/api-partner-scope.helper';
import {
  ConcurrentSessionsService,
  SessionsDb,
  STORE_ADMIN_APP_TYPE,
} from './services/concurrent-sessions.service';

/** Roles that open the store panel. */
const STORE_ENTRY_ROLES = [
  'store_admin',
  'owner',
  'manager',
  'admin',
  'super_admin',
];
/** Of those, the ones that enter any store of the organization; the rest need `store_users`. */
const ANY_STORE_ROLES = ['owner', 'admin', 'super_admin'];

@Injectable()
export class EnvironmentSwitchService {
  constructor(
    private readonly prismaService: GlobalPrismaService,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly auditService: AuditService,
    private readonly defaultPanelUIService: DefaultPanelUIService,
    private readonly s3Service: S3Service,
    private readonly concurrentSessions: ConcurrentSessionsService,
  ) {}

  /**
   * Active stores this person can enter with `switchEnvironment('STORE_ADMIN')`,
   * by its same rule: every store of the organization for `ANY_STORE_ROLES`,
   * only the assigned ones for the rest. A role given in one store counts only
   * there, as in the session it opens (`buildActiveUserRolesWhere`): a manager
   * of A assigned to B would enter B without that role. Read-only: it grants
   * nothing, and the switch checks the access again.
   */
  async listEnterableStores(
    userId: number,
  ): Promise<{ slug: string; name: string }[]> {
    const user = await this.prismaService.users.findUnique({
      where: { id: userId },
      select: {
        state: true,
        organization_id: true,
        organizations: { select: { account_type: true } },
        user_roles: {
          select: { store_id: true, roles: { select: { name: true } } },
        },
      },
    });
    if (!user || isSessionBlockedState(user.state)) {
      throw new UnauthorizedException('Usuario no encontrado');
    }

    /** Stores where one of `names` holds; `null` = the whole organization. */
    const storesOf = (names: readonly string[]): number[] | null => {
      const held = user.user_roles.filter((ur) =>
        names.includes(ur.roles?.name ?? ''),
      );
      return held.some((ur) => ur.store_id === null)
        ? null
        : held.flatMap((ur) => ur.store_id ?? []);
    };
    const any_store = storesOf(ANY_STORE_ROLES);
    const entry = storesOf(STORE_ENTRY_ROLES);
    if (
      !user.organization_id ||
      isApiPartnerOrg(user.organizations) ||
      entry?.length === 0
    ) {
      return [];
    }

    return this.prismaService.stores.findMany({
      where: {
        organization_id: user.organization_id,
        is_active: true,
        ...(any_store === null
          ? {}
          : {
              OR: [
                { id: { in: any_store } },
                {
                  ...(entry === null ? {} : { id: { in: entry } }),
                  store_users: { some: { user_id: userId } },
                },
              ],
            }),
      },
      select: { slug: true, name: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
  }

  async switchEnvironment(
    userId: number,
    targetEnvironment:
      | 'STORE_ADMIN'
      | 'ORG_ADMIN'
      | 'STORE_DELIVERY'
      | 'API_PARTNER_ADMIN',
    storeSlug?: string,
    client_info?: { ip_address?: string; user_agent?: string },
    session_options?: {
      /** QUI-1093: sesiones que el owner elige cerrar para entrar. */
      close_session_ids?: number[];
      /** QUI-1093: llave de la sesión del dispositivo que hace el cambio. */
      current_session_key?: string | null;
    },
  ) {
    // Validar que el usuario exista
    const user = await this.prismaService.users.findUnique({
      where: { id: userId },
      include: {
        user_roles: {
          include: {
            roles: {
              include: {
                role_permissions: {
                  include: {
                    permissions: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    // QUI-1045 — una cuenta desactivada, suspendida o archivada no abre otro
    // entorno con un access token que todavía no venció.
    if (!user || isSessionBlockedState(user.state)) {
      throw new UnauthorizedException('Usuario no encontrado');
    }

    // S14 (K1, K2): la cuenta aliado (`API_PARTNER`) y sus comercios solo se
    // administran desde la app del aliado; ninguna otra cuenta entra a ella.
    const organization = await this.prismaService.organizations.findUnique({
      where: { id: user.organization_id },
      select: { account_type: true },
    });
    const is_api_partner = isApiPartnerOrg(organization);
    if (
      is_api_partner &&
      API_PARTNER_BLOCKED_APP_TYPES.includes(targetEnvironment)
    ) {
      throw new ForbiddenException(API_PARTNER_STORE_BLOCKED_MESSAGE);
    }
    if (targetEnvironment === API_PARTNER_APP_TYPE && !is_api_partner) {
      throw new ForbiddenException(API_PARTNER_APP_ONLY_MESSAGE);
    }

    // Validar el entorno objetivo
    if (targetEnvironment === 'STORE_ADMIN' && !storeSlug) {
      throw new BadRequestException(
        'Se requiere el slug de la tienda para cambiar a STORE_ADMIN',
      );
    }

    // Verificar que el usuario tenga los roles necesarios.
    //
    // QUI-72 — Lectura deliberadamente ORG-WIDE. Es la puerta de ENTRADA al
    // entorno ("¿este usuario puede operar tiendas / la organización en algún
    // lado?"), y se evalúa ANTES de saber a qué tienda va: la auto-selección de
    // tienda (Estrategias 1/2/3, abajo) depende de `has_high_privilege`, que
    // depende de estos roles. Scopear aquí sería circular. Los roles y permisos
    // EFECTIVOS de la sesión resultante se recalculan más abajo, ya con
    // `store_id` resuelto (ver `effective_user_roles`).
    const user_role_names = user.user_roles
      .map((ur) => ur.roles?.name)
      .filter((name): name is string => Boolean(name));

    let store_id: number | null = null;
    let active_store: any = null;
    let active_store_settings: any = null;

    // 1. Lógica para STORE_ADMIN
    if (targetEnvironment === 'STORE_ADMIN') {
      const has_store_role = user_role_names.some((name) =>
        STORE_ENTRY_ROLES.includes(name),
      );

      if (!has_store_role) {
        throw new UnauthorizedException(
          'No tienes permisos para acceder al entorno de tienda',
        );
      }

      // Auto-selección de tienda si no se proporciona slug
      let effective_store_slug = storeSlug;
      const has_high_privilege = user_role_names.some((name) =>
        ANY_STORE_ROLES.includes(name),
      );

      if (!effective_store_slug) {
        // Estrategia 1: Main Store
        if (user.main_store_id) {
          const main_store = await this.prismaService.stores.findUnique({
            where: { id: user.main_store_id },
          });

          // Una main_store inactiva se ignora (cae a las Estrategias 2/3).
          if (
            main_store &&
            main_store.is_active &&
            main_store.organization_id === user.organization_id
          ) {
            const has_access = await this.prismaService.store_users.findUnique({
              where: {
                store_id_user_id: {
                  store_id: main_store.id,
                  user_id: user.id,
                },
              },
            });

            if (has_access || has_high_privilege) {
              effective_store_slug = main_store.slug;

              // AUTO-RELATION
              if (has_high_privilege && !has_access) {
                await this.prismaService.store_users.create({
                  data: { store_id: main_store.id, user_id: user.id },
                });
              }
            }
          }
        }

        // Estrategia 2: Primera tienda disponible (donde YA tiene acceso)
        if (!effective_store_slug) {
          const first_store_user =
            await this.prismaService.store_users.findFirst({
              where: {
                user_id: user.id,
                store: {
                  organization_id: user.organization_id,
                  is_active: true,
                },
              },
              include: { store: true },
              orderBy: { store_id: 'asc' },
            });
          if (first_store_user?.store) {
            effective_store_slug = first_store_user.store.slug;
          }
        }

        // Estrategia 3: High Privilege Fallback
        if (!effective_store_slug && has_high_privilege) {
          const first_org_store = await this.prismaService.stores.findFirst({
            where: { organization_id: user.organization_id, is_active: true },
            orderBy: { id: 'asc' },
          });
          if (first_org_store) {
            effective_store_slug = first_org_store.slug;
            // AUTO-RELATION
            await this.prismaService.store_users.create({
              data: { store_id: first_org_store.id, user_id: user.id },
            });
          }
        }
      }

      if (!effective_store_slug) {
        throw new BadRequestException(
          'No se pudo determinar el contexto de tienda. Proporcione store_slug explícitamente.',
        );
      }

      // Verificar la tienda final
      const store = await this.prismaService.stores.findFirst({
        where: {
          slug: effective_store_slug,
          organization_id: user.organization_id,
        },
        include: {
          store_settings: true,
          organizations: {
            include: {
              organization_settings: true,
              domain_settings: {
                where: {
                  is_primary: true,
                  status: 'active',
                },
              },
            },
          },
          domain_settings: STORE_AUTH_DOMAINS_INCLUDE,
          store_users: {
            where: {
              user_id: userId,
            },
          },
        },
      });

      if (!store) {
        throw new NotFoundException('Tienda no encontrada');
      }

      // Tienda inactiva: la auto-selección de arriba nunca la elige, así que
      // aquí solo llega con slug explícito. Owner/admin pueden abrirla a
      // propósito desde el panel de la organización (revisarla o
      // reactivarla); el resto de roles no. En ningún caso queda guardada
      // como main_store_id (ver más abajo).
      if (!store.is_active && !has_high_privilege) {
        throw new VendixHttpException(ErrorCodes.AUTH_STORE_INACTIVE_001);
      }

      // Verificar acceso final (redundante pero seguro)
      const has_access = has_high_privilege || store.store_users.length > 0;

      if (!has_access) {
        // Doble check por si se acaba de crear la relación y prisma no la trajo en el include anterior
        const specific_access = await this.prismaService.store_users.findFirst({
          where: { store_id: store.id, user_id: userId },
        });

        if (!specific_access) {
          if (has_high_privilege) {
            await this.prismaService.store_users.create({
              data: { store_id: store.id, user_id: userId },
            });
          } else {
            throw new UnauthorizedException('No tienes acceso a esta tienda');
          }
        }
      }

      store_id = store.id;
      active_store = store;
      active_store_settings = mergeStoreSettingsWithDefaults(
        store.store_settings?.settings,
      );
      active_store_settings.attendance = {
        enabled: !!store.attendance_enabled,
      };
    }

    if (targetEnvironment === API_PARTNER_APP_TYPE) {
      // Misma puerta que ORG_ADMIN: el aliado no tiene tienda activa.
      const has_partner_role =
        user_role_names.includes('org_admin') ||
        user_role_names.includes('owner') ||
        user_role_names.includes('super_admin');

      if (!has_partner_role) {
        throw new UnauthorizedException(
          'No tienes permisos para acceder a la app de aliado',
        );
      }
    }

    if (targetEnvironment === 'ORG_ADMIN') {
      const has_org_role =
        user_role_names.includes('org_admin') ||
        user_role_names.includes('owner') ||
        user_role_names.includes('super_admin');

      if (!has_org_role) {
        throw new UnauthorizedException(
          'No tienes permisos para acceder al entorno de organización',
        );
      }

      // Validate organization account_type allows ORG_ADMIN access
      if (organization?.account_type === 'SINGLE_STORE') {
        throw new ForbiddenException(
          'Tu cuenta está configurada como tienda única. Para acceder al entorno de organización, actualiza tu tipo de cuenta desde la configuración.',
        );
      }
    }

    // Generar tokens con scope específico para el cambio de entorno
    let organization_id: number;
    if (store_id) {
      // Switch a STORE_ADMIN: usar la org del store seleccionado
      const store = await this.prismaService.stores.findUnique({
        where: { id: store_id },
        select: { organization_id: true },
      });
      organization_id = store?.organization_id || user.organization_id;
    } else {
      // Switch a ORG_ADMIN: volver a la org original del usuario
      organization_id = user.organization_id;
    }

    // ✅ Incluir app_type en el payload — DomainScopeGuard depende de este claim
    // para enrutar /store/* vs /organization/*. targetEnvironment es la fuente
    // autoritativa: el usuario está cambiando explícitamente de dominio.
    // QUI-1093: el dispositivo conserva su sesión (misma llave `sid`) al
    // cambiar de entorno; sólo cambia la tienda/app que ocupa.
    const session_key = await this.reusableSessionKey(
      user.id,
      session_options?.current_session_key,
    );
    const payload = {
      sub: user.id,
      organization_id: organization_id,
      store_id: store_id,
      app_type: targetEnvironment,
      sid: session_key ?? this.concurrentSessions.newSessionKey(),
    };

    const accessTokenExpiry =
      this.configService.get<string>('JWT_EXPIRES_IN') || '1h';
    const refreshTokenExpiry =
      this.configService.get<string>('JWT_REFRESH_EXPIRES_IN') || '7d';

    const access_token = this.jwtService.sign(payload, {
      expiresIn: accessTokenExpiry as any,
    });

    const refresh_token = this.jwtService.sign(payload, {
      expiresIn: refreshTokenExpiry as any,
    });

    // Guardar sesión en DB
    const saveSession = (db: SessionsDb) =>
      this.createUserSession(
        user.id,
        refresh_token,
        client_info,
        {
          store_id,
          app_type: targetEnvironment,
          session_key: payload.sid,
          reuse: session_key !== null,
        },
        db,
      );

    // QUI-1093 — entrar a la app de administración de la tienda ocupa un cupo
    // del tope de sesiones concurrentes del plan. La sesión del propio
    // dispositivo no compite consigo misma: el cambio la reutiliza. El conteo
    // y la escritura de la fila van bajo el candado de la tienda: dos entradas
    // simultáneas con el cupo justo no pueden pasar las dos.
    if (targetEnvironment === STORE_ADMIN_APP_TYPE && store_id) {
      const lock_store_id = store_id;
      await this.concurrentSessions.withStoreLock(lock_store_id, async (tx) => {
        await this.concurrentSessions.assertCanOpen({
          actor: {
            userId: user.id,
            organizationId: user.organization_id,
            roleNames: user_role_names,
          },
          storeId: lock_store_id,
          closeSessionIds: session_options?.close_session_ids,
          currentSessionKey: session_options?.current_session_key ?? null,
          db: tx,
        });
        await saveSession(tx);
      });
    } else {
      await saveSession(this.prismaService);
    }

    // Actualizar app_type directamente (NO usar config.app legacy)
    await this.prismaService.user_settings.upsert({
      where: { user_id: userId },
      update: {
        app_type: targetEnvironment as any,
      },
      create: {
        user_id: userId,
        app_type: targetEnvironment as any,
        config: {},
      },
    });

    // También actualizar main_store_id cuando se cambia a STORE_ADMIN, salvo
    // que la tienda esté inactiva: abrirla para revisarla no la convierte en
    // la tienda de arranque del próximo login.
    if (
      targetEnvironment === 'STORE_ADMIN' &&
      store_id &&
      active_store?.is_active
    ) {
      await this.prismaService.users.update({
        where: { id: userId },
        data: { main_store_id: store_id },
      });
    }

    // Obtener el usuario completo con todas las relaciones necesarias.
    //
    // QUI-72 — AQUÍ SÍ se scopea: la tienda destino (`store_id`) ya está
    // resuelta, así que la sesión que devolvemos sólo puede llevar las
    // asignaciones vigentes en ella. `store_id` NULL en `user_roles` = org-wide
    // (aplica siempre); con valor = sólo esa tienda. Al cambiar a ORG_ADMIN
    // `store_id` es null y quedan únicamente las org-wide — fail-closed.
    // Éste es el punto que hace que cambiar de tienda cambie de verdad los
    // roles: antes, un usuario con rol sólo en la tienda A se lo llevaba a la B.
    const [complete_user, effective_user_roles] = await Promise.all([
      this.prismaService.users.findUnique({
        where: { id: userId },
        include: {
          organizations: {
            include: {
              organization_settings: true,
              domain_settings: {
                where: {
                  is_primary: true,
                  status: 'active',
                },
              },
            },
          },
          addresses: true,
        },
      }),
      this.prismaService.user_roles.findMany({
        where: buildActiveUserRolesWhere(userId, store_id),
        include: {
          roles: {
            include: {
              role_permissions: {
                include: { permissions: true },
              },
            },
          },
        },
      }),
    ]);

    if (!complete_user) {
      throw new Error('Usuario no encontrado');
    }

    // Transformar user_roles a roles array simple para compatibilidad con frontend
    const roles = effective_user_roles
      .map((ur) => ur.roles?.name)
      .filter(Boolean);

    const user_with_roles_array = {
      ...complete_user,
      roles,
    };

    // Obtener user_settings actualizados (después de la actualización)
    const user_settings = await this.prismaService.user_settings.findUnique({
      where: { user_id: userId },
    });
    const defaults = await this.defaultPanelUIService.generatePanelUI('');
    const permissions = this.getPermissionsFromRoles(effective_user_roles);

    // Registrar el cambio de entorno en auditoría
    await this.auditService.log({
      userId: userId,
      action: AuditAction.UPDATE,
      resource: AuditResource.USERS,
      metadata: {
        action: 'environment_switch',
        targetEnvironment,
        storeSlug: storeSlug || null,
      },
    });

    // Sin credenciales ni contadores de bloqueo en la respuesta
    const user_with_roles_and_password = omitSensitiveUserFields(
      user_with_roles_array,
    );

    const signedLogoUrl = await this.s3Service.signUrl(active_store?.logo_url);
    const cleanStore = active_store
      ? {
          id: active_store.id,
          name: active_store.name,
          slug: active_store.slug,
          legal_name: active_store.legal_name,
          tax_id: active_store.tax_id,
          tax_id_dv: active_store.tax_id_dv,
          nit_type: active_store.nit_type,
          created_at: active_store.created_at,
          updated_at: active_store.updated_at,
          is_active: active_store.is_active,
          logo_url: signedLogoUrl,
          manager_user_id: active_store.manager_user_id,
          organization_id: active_store.organization_id,
          store_code: active_store.store_code,
          store_type: active_store.store_type,
          timezone: active_store.timezone,
          operating_hours: active_store.operating_hours,
          onboarding: active_store.onboarding,
          default_location_id: active_store.default_location_id,
          organizations: active_store.organizations,
          domain_settings: active_store.domain_settings,
          store_users: active_store.store_users,
        }
      : null;

    // Agregar active_store al usuario para consistencia con login
    const user_with_store = {
      ...user_with_roles_and_password,
      store: cleanStore,
    };

    const userSettingsForResponse = user_settings
      ? {
          id: user_settings.id,
          user_id: user_settings.user_id,
          app_type: user_settings.app_type,
          config: mergeUserConfigPanelUi(
            user_settings.config as any,
            defaults.panel_ui,
            roles,
          ),
        }
      : null;

    const response = {
      // QUI-982: avatar firmado; la key cruda rompía la imagen en el header.
      user: await signUserAvatar(this.s3Service, user_with_store),
      user_settings: userSettingsForResponse,
      store_settings:
        targetEnvironment === 'STORE_ADMIN' ? active_store_settings : null,
      default_panel_ui: defaults.panel_ui,
      permissions,
      roles,
      access_token: access_token,
      refresh_token: refresh_token,
      token_type: 'Bearer',
      expires_in: this.parseExpiryToMilliseconds(accessTokenExpiry),
      updatedEnvironment: targetEnvironment,
    };

    return response;
  }

  private getPermissionsFromRoles(userRoles: any[]): string[] {
    const permissions = new Set<string>();

    for (const userRole of userRoles) {
      const rolePermissions = userRole.roles?.role_permissions ?? [];
      for (const rolePermission of rolePermissions) {
        const permissionName = rolePermission.permissions?.name;
        if (permissionName) {
          permissions.add(permissionName);
        }
      }
    }

    return Array.from(permissions);
  }

  /**
   * QUI-1093: llave de la sesión activa del dispositivo que hace el cambio,
   * si pertenece al usuario; `null` = se abre una sesión nueva (tokens
   * emitidos antes de las llaves).
   */
  private async reusableSessionKey(
    user_id: number,
    session_key: string | null | undefined,
  ): Promise<string | null> {
    if (!session_key) return null;
    const row = await this.prismaService.refresh_tokens.findUnique({
      where: { session_key },
      select: { user_id: true, revoked: true, expires_at: true },
    });
    if (!row || row.user_id !== user_id || row.revoked) return null;
    if (row.expires_at <= new Date()) return null;
    return session_key;
  }

  private async createUserSession(
    user_id: number,
    refresh_token: string,
    client_info?: {
      ip_address?: string;
      user_agent?: string;
    },
    session_scope?: {
      store_id: number | null;
      app_type: string;
      session_key: string;
      /** true: actualiza la fila de la sesión existente en vez de crear otra. */
      reuse: boolean;
    },
    /** QUI-1093: transacción del candado por tienda; el cliente global si no. */
    db: SessionsDb = this.prismaService,
  ) {
    const refreshTokenExpiry =
      this.configService.get<string>('JWT_REFRESH_EXPIRES_IN') || '7d';
    const expiryMs = this.parseExpiryToMilliseconds(refreshTokenExpiry);
    const device_fingerprint = this.generateDeviceFingerprint(client_info);
    const hashedRefreshToken = hmacSha256(
      refresh_token,
      getRefreshTokenHmacSecret(),
    );

    const scope = {
      store_id: session_scope?.store_id ?? null,
      app_type: session_scope?.app_type ?? null,
      session_key: session_scope?.session_key ?? null,
    };

    if (session_scope?.reuse) {
      await db.refresh_tokens.update({
        where: { session_key: session_scope.session_key },
        data: {
          token: hashedRefreshToken,
          expires_at: new Date(Date.now() + expiryMs),
          ip_address: client_info?.ip_address || null,
          user_agent: client_info?.user_agent || null,
          device_fingerprint: device_fingerprint,
          last_used: new Date(),
          store_id: scope.store_id,
          app_type: scope.app_type,
        },
      });
      return;
    }

    await db.refresh_tokens.create({
      data: {
        user_id: user_id,
        token: hashedRefreshToken,
        expires_at: new Date(Date.now() + expiryMs),
        ip_address: client_info?.ip_address || null,
        user_agent: client_info?.user_agent || null,
        device_fingerprint: device_fingerprint,
        last_used: new Date(),
        revoked: false,
        ...scope,
      },
    });
  }

  private parseExpiryToMilliseconds(expiry: string): number {
    const match = expiry.match(/^(\d+)([smhd])$/);
    if (!match) {
      return 7 * 24 * 60 * 60 * 1000;
    }

    const value = parseInt(match[1]);
    const unit = match[2];

    switch (unit) {
      case 's':
        return value * 1000;
      case 'm':
        return value * 60 * 1000;
      case 'h':
        return value * 60 * 60 * 1000;
      case 'd':
        return value * 24 * 60 * 60 * 1000;
      default:
        return 7 * 24 * 60 * 60 * 1000;
    }
  }

  private generateDeviceFingerprint(client_info?: {
    ip_address?: string;
    user_agent?: string;
  }): string {
    if (!client_info) {
      return 'unknown-device';
    }

    const browser = this.extractBrowserFromUserAgent(
      client_info.user_agent || '',
    );
    const os = this.extractOSFromUserAgent(client_info.user_agent || '');
    const fingerprint = `${browser}-${os}-${client_info.ip_address?.split('.')[0] || 'unknown'}`;
    const crypto = require('crypto');
    return crypto
      .createHash('sha256')
      .update(fingerprint)
      .digest('hex')
      .substring(0, 32);
  }

  private extractBrowserFromUserAgent(userAgent: string): string {
    if (!userAgent) return 'unknown';
    if (userAgent.includes('Chrome')) return 'Chrome';
    if (userAgent.includes('Firefox')) return 'Firefox';
    if (userAgent.includes('Safari') && !userAgent.includes('Chrome'))
      return 'Safari';
    if (userAgent.includes('Edge')) return 'Edge';
    if (userAgent.includes('Opera')) return 'Opera';
    return 'other';
  }

  private extractOSFromUserAgent(userAgent: string): string {
    if (!userAgent) return 'unknown';
    if (userAgent.includes('Windows NT 10.0')) return 'Windows10';
    if (userAgent.includes('Windows NT')) return 'Windows';
    if (userAgent.includes('Mac OS X')) return 'macOS';
    if (userAgent.includes('Linux')) return 'Linux';
    if (userAgent.includes('Android')) return 'Android';
    if (userAgent.includes('iPhone') || userAgent.includes('iPad'))
      return 'iOS';
    return 'other';
  }
}
