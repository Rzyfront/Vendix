import {
  ArgumentMetadata,
  BadRequestException,
  CanActivate,
  ExecutionContext,
  HttpException,
  Injectable,
  Paramtype,
  PipeTransform,
  RequestMethod,
  Type,
  ValidationPipe,
} from '@nestjs/common';
import {
  GUARDS_METADATA,
  INTERCEPTORS_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
  PIPES_METADATA,
  ROUTE_ARGS_METADATA,
} from '@nestjs/common/constants';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum';
import { DiscoveryService, MetadataScanner } from '@nestjs/core';
import type { InstanceWrapper } from '@nestjs/core/injector/instance-wrapper';
import { firstValueFrom, isObservable } from 'rxjs';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { flattenValidationMessages } from '../../../../common/validators/bulk-validation.util';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { fieldNames } from './mcp-config.fields';
import { PERMISSIONS_KEY } from '../../../auth/decorators/permissions.decorator';

/** `GET store/kds/:id`, tal como está montada, sin el prefijo `/api`. */
export type PanelRoute =
  `${'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'} store/${string}`;

export interface PanelCall {
  params?: Record<string, string | number>;
  query?: Record<string, unknown>;
  body?: Record<string, unknown>;
}

interface RouteArg {
  index: number;
  data?: unknown;
  pipes?: Array<PipeTransform | Type<PipeTransform>>;
  factory?: (data: unknown, context: ExecutionContext) => unknown;
}

interface Mounted {
  wrapper: InstanceWrapper;
  method: string;
}

/** El mismo del arranque (`main.ts`): un dato de más o mal escrito se rechaza. */
const GLOBAL_PIPE = new ValidationPipe({
  transform: true,
  whitelist: true,
  forbidNonWhitelisted: true,
  transformOptions: { enableImplicitConversion: true },
  exceptionFactory: (errors) =>
    new BadRequestException(flattenValidationMessages(errors)),
});

const PARAM_KINDS: Partial<Record<RouteParamtypes, Paramtype>> = {
  [RouteParamtypes.BODY]: 'body',
  [RouteParamtypes.QUERY]: 'query',
  [RouteParamtypes.PARAM]: 'param',
};

/**
 * QUI-1550 — ejecuta una ruta del panel dentro del mismo proceso, a nombre de la
 * persona del contexto: los mismos permisos, el mismo módulo activo, la misma
 * validación y el mismo servicio que usa la pantalla. No abre sesión, no lleva
 * `access_token` y no sale por HTTP.
 *
 * Solo `store/*`, y solo las rutas que declaran las fichas de configuración: la
 * IA nunca escribe una ruta.
 */
@Injectable()
export class McpPanelService {
  private routes?: Map<string, Mounted>;

  constructor(
    private readonly discovery: DiscoveryService,
    private readonly scanner: MetadataScanner,
  ) {}

  has(route: PanelRoute): boolean {
    return this.index().has(route);
  }

  /** Permisos de la ruta: basta uno. `[]`: basta entrar a la tienda. */
  permissions(route: PanelRoute): string[] {
    const { wrapper, method } = this.find(route);
    const handler = wrapper.instance[method];
    return (
      Reflect.getMetadata(PERMISSIONS_KEY, handler) ??
      Reflect.getMetadata(PERMISSIONS_KEY, wrapper.metatype as object) ??
      []
    );
  }

  /** Los datos que recibe la ruta, o `null` si no declara su forma. */
  bodyType(route: PanelRoute): Type<unknown> | null {
    const { wrapper, method } = this.find(route);
    const types = this.types(wrapper, method);
    for (const [key, arg] of this.args(wrapper, method)) {
      if (Number(key.split(':')[0]) !== RouteParamtypes.BODY || arg.data) continue;
      const type = types[arg.index];
      return type && type !== Object ? (type as Type<unknown>) : null;
    }
    return null;
  }

  /** Los filtros que recibe una lectura. */
  queryFields(route: PanelRoute): string[] {
    const { wrapper, method } = this.find(route);
    const types = this.types(wrapper, method);
    return this.args(wrapper, method).flatMap(([key, arg]) => {
      if (Number(key.split(':')[0]) !== RouteParamtypes.QUERY) return [];
      if (typeof arg.data === 'string') return [arg.data];
      const type = types[arg.index];
      return type && type !== Object ? fieldNames(type as Type<unknown>) : [];
    });
  }

  /** Permisos, módulo activo y datos, sin ejecutar nada. Lanza si algo falla. */
  async check(route: PanelRoute, call: PanelCall = {}): Promise<void> {
    await this.prepare(route, call);
  }

  /** Lo que la pantalla recibe en `data`. */
  async call(route: PanelRoute, call: PanelCall = {}): Promise<unknown> {
    return unwrap(await this.run(route, call));
  }

  /** Una lectura, como viajaría en JSON, y cuántos hay en total si lo dice. */
  async read(
    route: PanelRoute,
    call: PanelCall = {},
  ): Promise<{ data: unknown; total?: number }> {
    const answer = await this.run(route, call);
    const inner = unwrap(answer);
    const total = totalOf(answer) ?? totalOf(inner);
    return {
      data: inner === undefined ? null : JSON.parse(JSON.stringify(inner)),
      ...(total === undefined ? {} : { total }),
    };
  }

  private async run(route: PanelRoute, call: PanelCall): Promise<unknown> {
    const { wrapper, method, args } = await this.prepare(route, call);
    const result = wrapper.instance[method](...args);
    return isObservable(result) ? firstValueFrom(result) : result;
  }

  private async prepare(route: PanelRoute, call: PanelCall) {
    const { wrapper, method } = this.find(route);
    const handler = wrapper.instance[method] as (...args: unknown[]) => unknown;
    const request = this.request(route, call);
    const context = executionContext(wrapper.metatype as Type, handler, request);
    await this.guard(wrapper, handler, context);

    const types = this.types(wrapper, method);
    const pipes = [
      ...(Reflect.getMetadata(PIPES_METADATA, wrapper.metatype as object) ?? []),
      ...(Reflect.getMetadata(PIPES_METADATA, handler) ?? []),
    ];
    const args: unknown[] = [];
    for (const [key, arg] of this.args(wrapper, method)) {
      const kind = Number(key.split(':')[0]) as RouteParamtypes;
      if (arg.factory) {
        args[arg.index] = await arg.factory(arg.data, context);
        continue;
      }
      if (kind === RouteParamtypes.REQUEST) {
        args[arg.index] = request;
        continue;
      }
      const type = PARAM_KINDS[kind];
      // `@Res()`, archivos y cabeceras: nada de eso existe aquí.
      if (!type) throw new Error(`MCP panel: ${route} needs a real request`);
      const name = typeof arg.data === 'string' ? arg.data : undefined;
      const source = request[type === 'param' ? 'params' : type] as Record<
        string,
        unknown
      >;
      const metadata: ArgumentMetadata = {
        type,
        metatype: types[arg.index] as Type<unknown>,
        data: name,
      };
      let value: unknown = name ? source[name] : source;
      for (const pipe of [GLOBAL_PIPE, ...pipes, ...(arg.pipes ?? [])]) {
        value = await this.instance<PipeTransform>(wrapper, pipe).transform(
          value,
          metadata,
        );
      }
      args[arg.index] = value;
    }
    return { wrapper, method, args };
  }

  /** Los guards reales de la ruta. La persona ya viene reconocida en el contexto. */
  private async guard(
    wrapper: InstanceWrapper,
    handler: object,
    context: ExecutionContext,
  ): Promise<void> {
    const guards: unknown[] = [
      ...(Reflect.getMetadata(GUARDS_METADATA, wrapper.metatype as object) ?? []),
      ...(Reflect.getMetadata(GUARDS_METADATA, handler) ?? []),
    ];
    for (const guard of guards) {
      if (guard === JwtAuthGuard) continue;
      const answer = this.instance<CanActivate>(wrapper, guard).canActivate(
        context,
      );
      const allowed = isObservable(answer)
        ? await firstValueFrom(answer)
        : await answer;
      if (!allowed) throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);
    }
  }

  private instance<T>(wrapper: InstanceWrapper, token: unknown): T {
    if (typeof token !== 'function') return token as T;
    const found = (
      wrapper.host?.injectables.get(token as Type) ??
      wrapper.host?.providers.get(token as Type)
    )?.instance;
    if (found) return found as T;
    // Un pipe sin dependencias (`ParseIntPipe`) se crea solo.
    if (token.length === 0 && 'transform' in token.prototype) {
      return new (token as Type<T>)();
    }
    // Sin el guard no se sabe si se puede: no se pasa.
    throw new Error(`MCP panel: ${token.name} is not available`);
  }

  private request(route: PanelRoute, call: PanelCall) {
    const person = RequestContextService.asyncLocalStorage.getStore();
    if (!person?.user_id || !person.store_id || !person.organization_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    const [method, path] = route.split(' ');
    const params = Object.fromEntries(
      Object.entries(call.params ?? {}).map(([key, value]) => [
        key,
        String(value),
      ]),
    );
    const url = `/api/${path.replace(/:(\w+)/g, (_match, name: string) =>
      encodeURIComponent(params[name] ?? ''),
    )}`;
    return {
      method,
      path: url,
      url,
      originalUrl: url,
      route: { path: `/api/${path}` },
      params,
      query: call.query ?? {},
      body: call.body ?? {},
      headers: {} as Record<string, string>,
      get: (): undefined => undefined,
      user: {
        id: person.user_id,
        email: person.email ?? '',
        organization_id: person.organization_id,
        store_id: person.store_id,
        app_type: 'STORE_ADMIN',
        roles: person.roles ?? [],
        permissions: (person.permissions ?? []).map((name) => ({
          name,
          status: 'active',
          path: '',
          method: '',
        })),
        user_roles: [],
        session_key: null,
      },
    };
  }

  private args(wrapper: InstanceWrapper, method: string): [string, RouteArg][] {
    return Object.entries(
      (Reflect.getMetadata(
        ROUTE_ARGS_METADATA,
        wrapper.metatype as object,
        method,
      ) ?? {}) as Record<string, RouteArg>,
    );
  }

  private types(wrapper: InstanceWrapper, method: string): unknown[] {
    return (
      Reflect.getMetadata(
        'design:paramtypes',
        Object.getPrototypeOf(wrapper.instance),
        method,
      ) ?? []
    );
  }

  private find(route: PanelRoute): Mounted {
    const found = this.index().get(route);
    if (!found) throw new Error(`MCP panel: ${route} does not exist`);
    return found;
  }

  /** Se arma en el primer uso, con todos los módulos ya levantados. */
  private index(): Map<string, Mounted> {
    if (this.routes) return this.routes;
    const routes = new Map<string, Mounted>();
    for (const wrapper of this.discovery.getControllers()) {
      const { instance, metatype } = wrapper;
      if (!instance || !metatype) continue;
      const base = clean(Reflect.getMetadata(PATH_METADATA, metatype));
      if (!base.startsWith('store/')) continue;
      const prototype = Object.getPrototypeOf(instance);
      for (const method of this.scanner.getAllMethodNames(prototype)) {
        const handler = prototype[method];
        const verb = Reflect.getMetadata(METHOD_METADATA, handler);
        // Con archivos no hay equivalente aquí.
        if (verb === undefined || takesFiles(handler)) continue;
        const path = [base, clean(Reflect.getMetadata(PATH_METADATA, handler))]
          .filter(Boolean)
          .join('/');
        const key = `${RequestMethod[verb]} ${path}`;
        if (!routes.has(key)) routes.set(key, { wrapper, method });
      }
    }
    return (this.routes = routes);
  }
}

function executionContext(
  controller: Type,
  handler: (...args: unknown[]) => unknown,
  request: object,
): ExecutionContext {
  const args = [request, {}, () => undefined];
  return {
    getClass: () => controller,
    getHandler: () => handler,
    getType: () => 'http',
    getArgs: () => args,
    getArgByIndex: (index: number) => args[index],
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => args[1],
      getNext: () => args[2],
    }),
  } as unknown as ExecutionContext;
}

const clean = (path: unknown): string =>
  String((Array.isArray(path) ? path[0] : path) ?? '')
    .split('/')
    .filter(Boolean)
    .join('/');

const takesFiles = (handler: object): boolean =>
  (Reflect.getMetadata(INTERCEPTORS_METADATA, handler) ?? []).some(
    (interceptor: unknown) =>
      /\.single\(|\.array\(/.test(String(interceptor)),
  );

function totalOf(answer: unknown): number | undefined {
  const { meta, pagination, total } = (answer ?? {}) as {
    meta?: { total?: unknown };
    pagination?: { total?: unknown };
    total?: unknown;
  };
  return [meta?.total, pagination?.total, total].find(
    (value): value is number => typeof value === 'number',
  );
}

/**
 * Las pantallas reciben `{ success, data }`; aquí solo importa `data`. Varios
 * controladores devuelven su error en vez de lanzarlo: eso también es un fallo.
 */
function unwrap(answer: unknown): unknown {
  const failed = (answer ?? {}) as {
    success?: unknown;
    message?: unknown;
    error?: unknown;
    error_code?: unknown;
    statusCode?: unknown;
  };
  if (failed.success === false) {
    const detail =
      typeof failed.error === 'string'
        ? failed.error
        : (failed.error as { message?: unknown } | undefined)?.message;
    const message = [failed.message, detail]
      // Un error interno ocupa varias líneas: no le dice nada a la persona.
      .filter((text): text is string => typeof text === 'string' && !!text && !text.includes('\n'))
      .join(': ');
    const status = Number(failed.statusCode);
    throw new HttpException(
      {
        message: message || 'Vendix no pudo hacerlo.',
        ...(typeof failed.error_code === 'string' ? { error_code: failed.error_code } : {}),
      },
      status >= 400 && status < 600 ? status : 400,
    );
  }
  const wrapped =
    typeof answer === 'object' &&
    answer !== null &&
    'success' in answer &&
    'data' in answer;
  return wrapped ? (answer as { data: unknown }).data : answer;
}
