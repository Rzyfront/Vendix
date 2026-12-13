import { GUARDS_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator';
import { ImportsController } from './imports.controller';

/**
 * T0.5 (§7 Permisos): `@Permissions` sin `PermissionsGuard` es metadata
 * inerte, así que se fija que el guard esté y qué permiso exige cada ruta.
 * Crear y cancelar: `store:imports:use`; consultar: `use` o `read` (el servicio
 * filtra después por dueño del run o `read`). El origen siempre es `ui`.
 */
describe('ImportsController', () => {
  const permissionsOf = (method: keyof ImportsController) =>
    Reflect.getMetadata(PERMISSIONS_KEY, ImportsController.prototype[method]);

  it('vive en store/imports y aplica PermissionsGuard a toda la clase', () => {
    expect(Reflect.getMetadata(PATH_METADATA, ImportsController)).toBe('store/imports');
    expect(Reflect.getMetadata(GUARDS_METADATA, ImportsController)).toContain(PermissionsGuard);
  });

  it('crear y cancelar exigen store:imports:use; consultar acepta use o read', () => {
    expect(permissionsOf('create')).toEqual(['store:imports:use']);
    expect(permissionsOf('cancel')).toEqual(['store:imports:use']);
    expect(permissionsOf('get')).toEqual(['store:imports:use', 'store:imports:read']);
  });

  it('crea el run con origen «ui» y el contexto del botón, ignorando cualquier otro origen', async () => {
    const runs = { create: jest.fn(async () => ({ public_id: 'p' })) };
    const response = { success: jest.fn((data: unknown) => ({ success: true, data })) };
    const controller = new ImportsController(runs as any, response as any);

    await controller.create({ context: { module: 'customers' } } as any);

    expect(runs.create).toHaveBeenCalledWith({
      context: { module: 'customers', movement: undefined },
      origin: 'ui',
    });
  });
});
