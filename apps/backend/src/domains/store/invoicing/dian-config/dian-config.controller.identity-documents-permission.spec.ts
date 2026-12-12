import { PERMISSIONS_KEY } from '../../../auth/decorators/permissions.decorator';
import { DianConfigController } from './dian-config.controller';

/**
 * permisos-cajero (r1 H3).
 *
 * Como cajero con `invoicing:read` (para facturar desde el POS), no debo poder
 * descargar los documentos de identidad del trámite del certificado DIAN:
 * GET /store/invoicing/dian-config/:id/identity-documents exige
 * `invoicing:write`. PermissionsGuard acepta cualquiera de los permisos
 * declarados, así que `invoicing:read` no puede estar en la lista.
 */
describe('DianConfigController · permisos de documentos de identidad', () => {
  const permissionsOf = (method: keyof DianConfigController): string[] =>
    Reflect.getMetadata(
      PERMISSIONS_KEY,
      DianConfigController.prototype[method] as object,
    );

  it('GET :id/identity-documents exige invoicing:write y no acepta invoicing:read', () => {
    const permissions = permissionsOf('getIdentityDocuments');
    expect(permissions).toEqual(['invoicing:write']);
    expect(permissions).not.toContain('invoicing:read');
  });

  it('DELETE :id/identity-documents/:documentId sigue exigiendo invoicing:write', () => {
    expect(permissionsOf('deleteIdentityDocument')).toEqual(['invoicing:write']);
  });
});
