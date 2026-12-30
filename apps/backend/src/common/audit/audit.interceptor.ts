import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
  Logger,
} from '@nestjs/common';
import { SSE_METADATA } from '@nestjs/common/constants';
import { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';
import { AuditService, AuditAction, AuditResource } from './audit.service';
import { redactSensitiveRoute } from '../utils/sensitive-route.util';

@Injectable()
export class AuditInterceptor implements NestInterceptor {
  private readonly logger = new Logger(AuditInterceptor.name);

  constructor(private readonly auditService: AuditService) {}

  // Rutas que NO deben ser auditadas para evitar bucles infinito
  // Solo se excluyen endpoints que causarían recursividad infinita o problemas de rendimiento
  private readonly EXCLUDED_PATTERNS = [
    '/audit', // Audit endpoints (evita bucle infinito)
    '/health', // Health checks
    '/stats', // Statistics endpoints (evita bucle infinito)
    '/dashboard', // Dashboard data (evita problemas de rendimiento)
    '/metrics', // Metrics endpoints
    // Consola de tenants del super admin: se audita con su propio interceptor
    // (`TenantConsoleAuditInterceptor`). Este de aquí atribuiría la fila a la
    // organización del super admin —no a la del tenant configurado— y
    // clasificaría un cambio de configuración DIAN como una edición de tienda.
    '/superadmin/tenants',
    // QUI-1040: tickets efímeros de SSE nunca deben quedar en logs de auditoría.
    '/auth/stream-ticket',
  ];

  private shouldExclude(url: string): boolean {
    const cleanUrl = url.split('?')[0].toLowerCase();

    // Solo excluir patrones específicos que causan bucles
    return this.EXCLUDED_PATTERNS.some((pattern) =>
      cleanUrl.includes(pattern.toLowerCase()),
    );
  }

  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const request = context.switchToHttp().getRequest();
    const method = request.method;
    const url = redactSensitiveRoute(request.url);
    const body = request.body;
    const query = request.query;
    const user = request.user;
    const userId = user?.id;

    // No auditar si no hay usuario autenticado
    if (!userId) {
      return next.handle();
    }

    // No auditar peticiones a endpoints excluidos (evita bucle infinito)
    if (this.shouldExclude(url)) {
      return next.handle();
    }

    // Extract IP address and user agent from request
    const raw_ip = request.ip || request.connection?.remoteAddress;
    const ip_address = Array.isArray(raw_ip) ? raw_ip[0] : String(raw_ip || '');
    const user_agent = request.headers['user-agent'] || '';

    // QUI-1396: una respuesta en vivo es una sola consulta. Sin esto se
    // guardaba una fila por cada mensaje (también por cada latido).
    const isLive =
      Reflect.getMetadata(SSE_METADATA, context.getHandler()) === true;
    let audited = false;

    return next.handle().pipe(
      tap(async (data) => {
        if (isLive && audited) return;
        audited = true;
        try {
          // Obtener organization_id y store_id del contexto o del body/query
          const organizationId = this.getOrganizationId(request);
          const storeId = this.getStoreId(request);

          if (method === 'GET') {
            await this.logGetOperation(
              userId,
              organizationId,
              storeId,
              url,
              query,
              ip_address,
              user_agent,
            );
          } else if (method === 'POST' && this.isFlowOperation(url)) {
            // Flow operations (state transitions) are logged as UPDATE
            await this.logFlowOperation(
              userId,
              organizationId,
              storeId,
              url,
              body,
              data,
              ip_address,
              user_agent,
            );
          } else if (method === 'POST' && this.isCreateOperation(url)) {
            await this.logCreateOperation(
              userId,
              organizationId,
              storeId,
              url,
              data,
              ip_address,
              user_agent,
            );
          } else if (
            (method === 'PUT' || method === 'PATCH') &&
            this.isUpdateOperation(url, method)
          ) {
            await this.logUpdateOperation(
              userId,
              organizationId,
              storeId,
              url,
              body,
              data,
              ip_address,
              user_agent,
            );
          } else if (
            (method === 'DELETE' || url.includes('/delete')) &&
            this.isDeleteOperation(url, method)
          ) {
            await this.logDeleteOperation(
              userId,
              organizationId,
              storeId,
              url,
              ip_address,
              user_agent,
            );
          }
        } catch (error) {
          // CP-PURCHASE-TRANSPARENCY H.3 — este `catch` estaba VACÍO, con solo
          // el comentario «Error logging audit». Tragarse el error sin dejar
          // rastro convierte una auditoría que dejó de escribirse en un evento
          // invisible: la tabla simplemente deja de tener filas y nadie se
          // entera hasta que alguien va a investigar un incidente y no
          // encuentra nada.
          //
          // Se sigue sin re-lanzar A PROPÓSITO: esto corre en el `tap` de la
          // respuesta, ya con el handler resuelto, y una auditoría rota no debe
          // tumbar una operación de negocio que ya se completó. Pero deja
          // evidencia.
          this.logger.error(
            `Fallo al auditar ${method} ${url} (user=${userId}): ${
              redactSensitiveRoute(error?.message || error, request.url)
            }`,
            redactSensitiveRoute(error?.stack, request.url),
          );
        }
      }),
    );
  }

  private getOrganizationId(request: any): number | undefined {
    // 1. Del usuario autenticado
    if (request.user?.organization_id) {
      return request.user.organization_id;
    }

    // 2. Intentar obtener del body o query o params
    const bodyOrgId =
      request.body?.organization_id || request.body?.organizationId;
    const queryOrgId =
      request.query?.organization_id || request.query?.organizationId;
    const paramOrgId =
      request.params?.organization_id || request.params?.organizationId;

    if (bodyOrgId) return parseInt(bodyOrgId);
    if (queryOrgId) return parseInt(queryOrgId);
    if (paramOrgId) return parseInt(paramOrgId);

    // 3. Intentar extraer de la URL si tiene el patrón /organizations/:id/
    const urlSegments = request.url.split('/');
    const orgIndex = urlSegments.indexOf('organizations');
    if (orgIndex !== -1 && urlSegments[orgIndex + 1]) {
      const id = parseInt(urlSegments[orgIndex + 1]);
      if (!isNaN(id)) return id;
    }

    return undefined;
  }

  private getStoreId(request: any): number | undefined {
    // 1. Del usuario autenticado
    if (request.user?.store_id) {
      return request.user.store_id;
    }

    // 2. Intentar obtener del body o query o params
    const bodyStoreId = request.body?.store_id || request.body?.storeId;
    const queryStoreId = request.query?.store_id || request.query?.storeId;
    const paramStoreId =
      request.params?.store_id || request.params?.storeId || request.params?.id; // En rutas de stores, :id suele ser el storeId

    // Si la URL empieza por /store/ o contiene /stores/, el siguiente segmento suele ser el ID en rutas RESTful
    const urlSegments = request.url
      .split('?')[0]
      .split('/')
      .filter((s) => s);

    if (bodyStoreId) return parseInt(bodyStoreId);
    if (queryStoreId) return parseInt(queryStoreId);
    if (paramStoreId && request.url.includes('/stores/'))
      return parseInt(paramStoreId);

    // 3. Lógica específica de segmentos URL
    const storeIndex = urlSegments.indexOf('stores');
    if (storeIndex !== -1 && urlSegments[storeIndex + 1]) {
      const id = parseInt(urlSegments[storeIndex + 1]);
      if (!isNaN(id)) return id;
    }

    return undefined;
  }

  private isCreateOperation(url: string): boolean {
    return (
      url.includes('/create') ||
      url.includes('/register') ||
      (url.includes('/api/') &&
        !url.includes('/update') &&
        !url.includes('/edit') &&
        !url.includes('/delete')) ||
      // General REST POST usually means create if not a specific action
      (!url.includes('/search') &&
        !url.includes('/login') &&
        !url.includes('/logout'))
    );
  }

  private isUpdateOperation(url: string, method: string): boolean {
    return (
      url.includes('/update') ||
      url.includes('/edit') ||
      ((method === 'PUT' || method === 'PATCH') &&
        !url.includes('/create') &&
        !url.includes('/register') &&
        !url.includes('/delete'))
    );
  }

  private isDeleteOperation(url: string, method: string): boolean {
    return (
      method === 'DELETE' || url.includes('/delete') || url.includes('/remove')
    );
  }

  private async logGetOperation(
    userId: number,
    organizationId: number | undefined,
    storeId: number | undefined,
    url: string,
    query: any,
    ipAddress: string,
    userAgent: string,
  ) {
    const resource = this.extractResourceFromUrl(url);
    const resourceId = this.extractIdFromUrl(url);

    if (resource) {
      const hasQuery = Object.keys(query).length > 0;
      const action = hasQuery ? AuditAction.SEARCH : AuditAction.VIEW;

      await this.auditService.log({
        userId,
        organizationId,
        storeId,
        action,
        resource,
        resourceId: resourceId || undefined,
        metadata: hasQuery ? { query } : undefined,
        ipAddress,
        userAgent,
      });
    }
  }

  private async logCreateOperation(
    userId: number,
    organizationId: number | undefined,
    storeId: number | undefined,
    url: string,
    data: any,
    ipAddress: string,
    userAgent: string,
  ) {
    const resource = this.extractResourceFromUrl(url);
    // Handle ResponseService wrapper: { success: true, message: "...", data: {...} }
    const actualData = data?.data || data;
    if (resource && actualData?.id) {
      await this.auditService.log({
        userId,
        organizationId,
        storeId,
        action: AuditAction.CREATE,
        resource,
        resourceId: actualData.id,
        newValues: actualData,
        ipAddress,
        userAgent,
      });
    }
  }

  private async logUpdateOperation(
    userId: number,
    organizationId: number | undefined,
    storeId: number | undefined,
    url: string,
    oldData: any,
    newData: any,
    ipAddress: string,
    userAgent: string,
  ) {
    const resource = this.extractResourceFromUrl(url);
    // Handle ResponseService wrapper: { success: true, message: "...", data: {...} }
    const actualNewData = newData?.data || newData;
    const resourceId =
      this.extractIdFromUrl(url) || actualNewData?.id || oldData?.id;

    if (resource && resourceId) {
      await this.auditService.log({
        userId,
        organizationId,
        storeId,
        action: AuditAction.UPDATE,
        resource,
        resourceId,
        oldValues: oldData,
        newValues: actualNewData,
        metadata: { method: 'UPDATE' },
        ipAddress,
        userAgent,
      });
    }
  }

  private async logDeleteOperation(
    userId: number,
    organizationId: number | undefined,
    storeId: number | undefined,
    url: string,
    ipAddress: string,
    userAgent: string,
  ) {
    // QUI-1530: archivar una receta no dejaba rastro y la papelera no sabía
    // quién lo hizo. Solo esa ruta: sus líneas y `/hard` siguen igual.
    const recipeId = /\/store\/recipes\/(\d{1,9})\/?(?:\?.*)?$/.exec(url)?.[1];
    const resource = recipeId ? 'recipes' : this.extractResourceFromUrl(url);
    const resourceId = recipeId ? Number(recipeId) : this.extractIdFromUrl(url);
    if (resource && resourceId) {
      await this.auditService.log({
        userId,
        organizationId,
        storeId,
        action: AuditAction.DELETE,
        resource,
        resourceId,
        oldValues: {},
        ipAddress,
        userAgent,
      });
    }
  }

  private isFlowOperation(url: string): boolean {
    return url.includes('/flow/') && !url.includes('/transitions');
  }

  private async logFlowOperation(
    userId: number,
    organizationId: number | undefined,
    storeId: number | undefined,
    url: string,
    requestBody: any,
    responseData: any,
    ipAddress: string,
    userAgent: string,
  ) {
    const resource = this.extractResourceFromUrl(url);
    const resourceId = this.extractIdFromUrl(url);
    const actualData = responseData?.data || responseData;

    if (resource && resourceId) {
      // Extract the flow action from URL (e.g., /flow/confirm-payment -> confirm-payment)
      const flowAction = this.extractFlowAction(url);

      await this.auditService.log({
        userId,
        organizationId,
        storeId,
        action: AuditAction.UPDATE,
        resource,
        resourceId,
        oldValues: requestBody || {},
        newValues: actualData || {},
        metadata: { method: 'FLOW', flow_action: flowAction },
        ipAddress,
        userAgent,
      });
    }
  }

  private extractFlowAction(url: string): string {
    const cleanUrl = url.split('?')[0];
    const segments = cleanUrl.split('/').filter((s) => s);
    const flowIndex = segments.indexOf('flow');
    if (flowIndex !== -1 && segments[flowIndex + 1]) {
      return segments[flowIndex + 1];
    }
    return 'unknown';
  }

  private extractResourceFromUrl(url: string): AuditResource | string | null {
    const cleanUrl = url.split('?')[0];
    const segments = cleanUrl.split('/').filter((s) => s);
    const resourceMap: Record<string, AuditResource> = {
      users: AuditResource.USERS,
      organizations: AuditResource.ORGANIZATIONS,
      stores: AuditResource.STORES,
      products: AuditResource.PRODUCTS,
      orders: AuditResource.ORDERS,
      auth: AuditResource.AUTH,
      roles: AuditResource.ROLES,
      permissions: AuditResource.PERMISSIONS,
      addresses: AuditResource.ADDRESSES,
      categories: AuditResource.CATEGORIES,
      brands: AuditResource.BRANDS,
      customers: AuditResource.CUSTOMERS,
      suppliers: AuditResource.SUPPLIERS,
      inventory: AuditResource.INVENTORY,
      'stock-levels': AuditResource.STOCK_LEVELS,
      transactions: AuditResource.TRANSACTIONS,
      payments: AuditResource.PAYMENTS,
      taxes: AuditResource.TAXES,
      domains: AuditResource.DOMAINS,
      settings: AuditResource.SETTINGS,
      'onboarding-wizard': AuditResource.SYSTEM,
      onboarding: AuditResource.SYSTEM,
      upload: AuditResource.SYSTEM,
    };

    // Try to find the most specific resource (last matching segment)
    for (let i = segments.length - 1; i >= 0; i--) {
      const segment = segments[i];
      if (resourceMap[segment]) {
        return resourceMap[segment];
      }
    }

    return null;
  }

  private extractIdFromUrl(url: string): number | null {
    const cleanUrl = url.split('?')[0];
    const segments = cleanUrl.split('/').filter((s) => s);

    // B3 (release-855): order sub-routes (`/orders/:id/flow/pay`,
    // `/orders/:id/items/:itemId/deliver`, `/orders/:id/refunds/:refundId`,
    // …) carry their OWN numeric segments AFTER the order id (item id,
    // refund id, payment id…). Scanning from the end for "the last numeric
    // segment" picked up that nested id instead, so `OrdersService.getTimeline`
    // (filtered by `resource_id === orderId`) silently dropped every
    // sub-route action from the order's audit timeline. Scoped narrowly to
    // `orders`: when the segment right after it is numeric, that IS the
    // order id — regardless of what follows in the path.
    const ordersIndex = segments.indexOf('orders');
    if (ordersIndex !== -1 && ordersIndex + 1 < segments.length) {
      const candidate = segments[ordersIndex + 1];
      const orderId = parseInt(candidate, 10);
      if (!isNaN(orderId) && candidate.length < 10) {
        return orderId;
      }
    }

    // Look for the last numeric segment that isn't at a known resource position
    for (let i = segments.length - 1; i >= 0; i--) {
      const id = parseInt(segments[i]);
      if (!isNaN(id) && segments[i].length < 10) {
        // Simple check to avoid some large numbers/timestamps if any
        return id;
      }
    }
    return null;
  }
}
