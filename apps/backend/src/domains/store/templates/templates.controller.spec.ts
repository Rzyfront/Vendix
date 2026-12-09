import 'reflect-metadata';
import { PATH_METADATA, METHOD_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator';
import { TemplatesController } from './templates.controller';
import { PrintFormatsController } from '../print-formats/controllers/print-formats.controller';
import { RequestContextService } from '@common/context/request-context.service';
import { PrintTemplatesLibraryController } from '../print-formats/controllers/print-templates-library.controller';
import { EmailTemplateLibraryController } from '../settings/email-template-library/email-template-library.controller';
import { WhatsappTemplatesController } from '../customers/crm/templates/whatsapp-templates.controller';

/**
 * QUI-1199 P5 (D3, D38) · Permisos de la API de plantillas.
 *
 * Como administrador de una tienda, quiero que un rol con «Ver plantillas» o
 * «Gestionar plantillas» pueda usar el módulo y que los roles que ya tenían
 * el permiso viejo de cada canal sigan entrando como siempre, para que nadie
 * pierda acceso ni gane más del que su rol da.
 */
const READ_ANY = [
  'store:templates:read',
  'store:templates:manage',
  'store:settings:read',
  'store:email_templates:read',
  'store:social_sales:read',
  'store:settings:update',
  'store:email_templates:write',
  'store:social_sales:manage',
  'invoicing:read',
  'store:crm_campaigns:send',
];
const MANAGE_ANY = [
  'store:templates:manage',
  'store:settings:update',
  'store:email_templates:write',
  'store:social_sales:manage',
];

type Handler = keyof TemplatesController;

function route(controller: object, handler: string) {
  const fn = (controller as Record<string, unknown>)[handler] as object;
  return {
    path: Reflect.getMetadata(PATH_METADATA, fn) as string,
    method: Reflect.getMetadata(METHOD_METADATA, fn) as RequestMethod,
    permissions: Reflect.getMetadata(PERMISSIONS_KEY, fn) as string[],
  };
}

describe('TemplatesController (QUI-1199 P5)', () => {
  const proto = TemplatesController.prototype;

  it('vive en store/templates (las filas de permiso de D38 apuntan a esa ruta)', () => {
    expect(Reflect.getMetadata(PATH_METADATA, TemplatesController)).toBe('store/templates');
  });

  it.each<[Handler, RequestMethod, string, string[]]>([
    ['list', RequestMethod.GET, '/', READ_ANY],
    ['create', RequestMethod.POST, '/', MANAGE_ANY],
    ['usage', RequestMethod.GET, ':channel/:ref/usage', READ_ANY],
    ['versions', RequestMethod.GET, ':channel/:ref/versions', READ_ANY],
    ['version', RequestMethod.GET, ':channel/:ref/versions/:versionId', READ_ANY],
    ['restore', RequestMethod.POST, ':channel/:ref/versions/:versionId/restore', MANAGE_ANY],
    ['factory', RequestMethod.POST, ':channel/:ref/factory', MANAGE_ANY],
    ['setActive', RequestMethod.PATCH, ':channel/:ref/active', MANAGE_ANY],
    ['duplicate', RequestMethod.POST, ':channel/:ref/duplicate', MANAGE_ANY],
    ['remove', RequestMethod.DELETE, ':channel/:ref', MANAGE_ANY],
  ])('%s → %s %s con los permisos del módulo o del canal viejo', (handler, method, path, permissions) => {
    const meta = route(proto, handler);
    expect(meta.method).toBe(method);
    expect(meta.path).toBe(path);
    expect(meta.permissions).toEqual(permissions);
  });
});

describe('Controladores de cada canal aceptan también el permiso nuevo (D3)', () => {
  it.each<[string, object, string, string]>([
    ['impresión · listar', PrintFormatsController.prototype, 'listFormats', 'store:templates:read'],
    ['impresión · detalle', PrintFormatsController.prototype, 'getFormatDetail', 'store:templates:read'],
    ['impresión · vista previa', PrintFormatsController.prototype, 'previewFormat', 'store:templates:read'],
    ['impresión · guardar', PrintFormatsController.prototype, 'updateFormat', 'store:templates:manage'],
    ['impresión · restablecer', PrintFormatsController.prototype, 'resetFormat', 'store:templates:manage'],
    ['biblioteca · listar', PrintTemplatesLibraryController.prototype, 'listTemplates', 'store:templates:read'],
    ['biblioteca · editar', PrintTemplatesLibraryController.prototype, 'updateTemplate', 'store:templates:manage'],
    ['biblioteca · eliminar', PrintTemplatesLibraryController.prototype, 'deleteTemplate', 'store:templates:manage'],
    ['biblioteca · duplicar', PrintTemplatesLibraryController.prototype, 'duplicateTemplate', 'store:templates:manage'],
    ['correo · listar', EmailTemplateLibraryController.prototype, 'findAll', 'store:templates:read'],
    ['correo · guardar', EmailTemplateLibraryController.prototype, 'update', 'store:templates:manage'],
    ['correo · eliminar', EmailTemplateLibraryController.prototype, 'remove', 'store:templates:manage'],
    ['WhatsApp · listar', WhatsappTemplatesController.prototype, 'list', 'store:templates:read'],
    ['WhatsApp · guardar', WhatsappTemplatesController.prototype, 'update', 'store:templates:manage'],
    ['WhatsApp · eliminar', WhatsappTemplatesController.prototype, 'remove', 'store:templates:manage'],
  ])('%s', (_label, proto, handler, permission) => {
    expect(route(proto, handler).permissions).toContain(permission);
  });

  // r6 H10 · managing a channel also reads it: a role with only «Gestionar
  // plantillas» (or the old manage permission) lists and sees what it saves.
  it.each<[string, object, string, string]>([
    ['impresión · listar', PrintFormatsController.prototype, 'listFormats', 'store:settings:update'],
    ['impresión · detalle', PrintFormatsController.prototype, 'getFormatDetail', 'store:settings:update'],
    ['impresión · vista previa', PrintFormatsController.prototype, 'previewFormat', 'store:settings:update'],
    ['biblioteca · listar', PrintTemplatesLibraryController.prototype, 'listTemplates', 'store:settings:update'],
    ['correo · listar', EmailTemplateLibraryController.prototype, 'findAll', 'store:email_templates:write'],
    ['WhatsApp · listar', WhatsappTemplatesController.prototype, 'list', 'store:social_sales:manage'],
  ])('r6 H10 · %s también con permiso de gestión', (_label, proto, handler, legacyManage) => {
    expect(route(proto, handler).permissions).toEqual(expect.arrayContaining(['store:templates:manage', legacyManage]));
  });

  it('los permisos viejos se conservan (nadie pierde acceso)', () => {
    expect(route(PrintFormatsController.prototype, 'updateFormat').permissions).toContain('store:settings:update');
    expect(route(EmailTemplateLibraryController.prototype, 'findAll').permissions).toContain(
      'store:email_templates:read',
    );
    expect(route(WhatsappTemplatesController.prototype, 'list').permissions).toEqual(
      expect.arrayContaining(['store:social_sales:read', 'store:crm_campaigns:send']),
    );
    // Rendering for POS and invoicing does not depend on the templates module.
    expect(route(PrintFormatsController.prototype, 'renderDocument').permissions).not.toContain(
      'store:templates:read',
    );
  });
});

/**
 * r7 H11 · Historia: como encargado con solo «Ver plantillas», abro el ticket
 * POS y veo la vista previa con los ejemplos; elegir un documento real (con
 * los datos de un cliente) me pide el permiso de ver esos datos, como el
 * correo y WhatsApp piden el de clientes u órdenes.
 */
describe('r7 H11 · la vista previa de impresión con un documento real exige el permiso de esos datos', () => {
  /** The two endpoints under test plus the doubles they call (private deps of the real class). */
  interface PreviewApi {
    previewFormat: PrintFormatsController['previewFormat'];
    getRecentDocuments: PrintFormatsController['getRecentDocuments'];
    gatewayService: { preview: jest.Mock };
    documentIndexService: { listRecent: jest.Mock };
  }
  const controller = (): PreviewApi =>
    Object.assign(Object.create(PrintFormatsController.prototype) as PrintFormatsController, {
      gatewayService: { preview: jest.fn().mockResolvedValue({ html: '<p/>' }) },
      documentIndexService: { listRecent: jest.fn().mockResolvedValue([]) },
      responseService: { success: (data: unknown) => ({ success: true, data }) },
    }) as PreviewApi;
  const as = (permissions: string[]) =>
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 2, permissions } as never);
  afterEach(() => jest.restoreAllMocks());

  it('solo con el permiso de plantillas: ejemplos sí, documento real y listado no (AUTH_PERM_001)', async () => {
    as(['store:templates:read']);
    const api = controller();
    await expect(api.previewFormat('pos_sale_ticket', {})).resolves.toMatchObject({ success: true });
    await expect(api.previewFormat('pos_sale_ticket', { sample_document_id: 7 })).rejects.toMatchObject({ errorCode: 'AUTH_PERM_001' });
    await expect(api.getRecentDocuments('pos_sale_ticket')).rejects.toMatchObject({ errorCode: 'AUTH_PERM_001' });
    expect(api.gatewayService.preview).toHaveBeenCalledTimes(1);
    expect(api.documentIndexService.listRecent).not.toHaveBeenCalled();
  });

  it.each(['store:settings:read', 'store:settings:update', 'invoicing:read'])(
    'con %s (quien ya lo veía antes del módulo) sigue viendo documentos reales',
    async (permission) => {
      as(['store:templates:read', permission]);
      const api = controller();
      await expect(api.previewFormat('pos_sale_ticket', { sample_document_id: 7 })).resolves.toMatchObject({ success: true });
      await expect(api.getRecentDocuments('pos_sale_ticket')).resolves.toMatchObject({ success: true });
    },
  );
});

describe('TemplatesController · version id from the URL (QUI-1199 r8 H32)', () => {
  function versionsApi() {
    const templates = {
      getVersion: jest.fn().mockResolvedValue({ id: 5 }),
      restoreVersion: jest.fn().mockResolvedValue({ id: 5 }),
    };
    const responseService = { success: jest.fn((data: unknown) => ({ success: true, data })) };
    const api = new TemplatesController(templates as never, responseService as never);
    return { api, templates };
  }

  it.each(['2147483648', '99999999999', '0', '-1', 'abc', '1.5'])(
    '%s is a version that does not exist: 404 TEMPLATE_VERSION_NOT_FOUND_001 without querying',
    async (raw) => {
      const { api, templates } = versionsApi();
      await expect(api.version('email', '12', raw)).rejects.toMatchObject({ errorCode: 'TEMPLATE_VERSION_NOT_FOUND_001' });
      await expect(api.restore('email', '12', raw)).rejects.toMatchObject({ errorCode: 'TEMPLATE_VERSION_NOT_FOUND_001' });
      expect(templates.getVersion).not.toHaveBeenCalled();
      expect(templates.restoreVersion).not.toHaveBeenCalled();
    },
  );

  it('a valid id reaches the service as a number, as with ParseIntPipe', async () => {
    const { api, templates } = versionsApi();
    await api.version('email', '12', '2147483647');
    await api.restore('email', '12', '5');
    expect(templates.getVersion).toHaveBeenCalledWith('email', '12', 2147483647);
    expect(templates.restoreVersion).toHaveBeenCalledWith('email', '12', 5);
  });
});
