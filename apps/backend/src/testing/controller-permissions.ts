import 'reflect-metadata';
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { RequestMethod, Type } from '@nestjs/common';
import { PermissionsGuard } from '../domains/auth/guards/permissions.guard';
import { PERMISSIONS_KEY } from '../domains/auth/decorators/permissions.decorator';

/** Un handler HTTP del controlador con lo que declara por reflexión. */
export interface RouteHandlerPermissions {
  handler: string;
  route: string;
  permissions: string[];
}

/**
 * Lista los handlers HTTP (con `@Get/@Post/...`) de un controlador y los
 * permisos que declara cada uno con `@Permissions` (en el método o, si no, en
 * la clase), en el orden del prototipo.
 */
export function routeHandlerPermissions(controller: Type<unknown>): RouteHandlerPermissions[] {
  const proto = controller.prototype;
  const class_permissions: string[] = Reflect.getMetadata(PERMISSIONS_KEY, controller) ?? [];
  return Object.getOwnPropertyNames(proto)
    .filter((name) => name !== 'constructor')
    .filter((name) => Reflect.getMetadata(PATH_METADATA, proto[name]) !== undefined)
    .map((name) => {
      const method: RequestMethod = Reflect.getMetadata(METHOD_METADATA, proto[name]);
      const path: string = Reflect.getMetadata(PATH_METADATA, proto[name]);
      return {
        handler: name,
        route: `${RequestMethod[method]} ${path}`,
        permissions: Reflect.getMetadata(PERMISSIONS_KEY, proto[name]) ?? class_permissions,
      };
    });
}

/** `PermissionsGuard` está en la clase o en el handler indicado. */
export function hasPermissionsGuard(controller: Type<unknown>, handler?: string): boolean {
  const class_guards: unknown[] = Reflect.getMetadata(GUARDS_METADATA, controller) ?? [];
  const handler_guards: unknown[] = handler
    ? Reflect.getMetadata(GUARDS_METADATA, controller.prototype[handler]) ?? []
    : [];
  return [...class_guards, ...handler_guards].includes(PermissionsGuard);
}
