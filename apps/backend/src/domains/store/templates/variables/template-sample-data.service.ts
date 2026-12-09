import { Injectable } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { TemplateTokenResolver } from '../../template-flows/template-token-resolver.service';
import { canAccessTemplatesChannel } from '../templates-permissions.constant';
import { requireTemplatesStoreScope } from '../core/store-scope';
import { buildEmailVariableCatalog, buildWhatsappVariableCatalog } from './message-variables.catalog';
import type { SampleTemplateVariablesDto } from './template-variables.dto';

/**
 * QUI-1199 (D93) · Values the message editors preview with: the real data of a
 * customer and/or an order of the store, or the example of the catalog when a
 * variable has no real value. It only reads through `TemplateTokenResolver`
 * (the one that fills the real sends), so the preview says what a send says.
 * Always per store: a customer or order of another store fills nothing (the
 * order answers 404).
 */
/** Permission to preview with a real customer (the one of the customers list). */
export const SAMPLE_CUSTOMER_PERMISSION = 'store:customers:read';
/** Permission to preview with a real order (the one of the orders list). */
export const SAMPLE_ORDER_PERMISSION = 'store:orders:read';

/**
 * Real data of a customer or an order is read with the
 * permission of that data, not only with the templates one: holding a template
 * permission must not open every customer's contact data by id. Throws
 * `AUTH_PERM_001` before anything is read. Shared by the message sample, the
 * e-mail preview and the e-mail test send.
 *
 * `legacyCustomerPermissions`: the permissions that already previewed with a
 * real customer before the templates module (the e-mail preview took
 * `store:email_templates:read`, the test send `store:email_templates:write`),
 * so no role loses what it had. A real order is new and always needs its own.
 */
export function assertRealSampleDataAccess(
  ids: { customer_id?: number | null; order_id?: number | null },
  legacyCustomerPermissions: readonly string[] = [],
): void {
  if (!ids.customer_id && !ids.order_id) return;
  const context = RequestContextService.getContext();
  const granted = new Set(context?.permissions ?? []);
  const requires = (permission: string, what: string, legacy: readonly string[] = []) => {
    if (!context?.is_super_admin && !granted.has(permission) && !legacy.some((p) => granted.has(p))) {
      throw new VendixHttpException(
        ErrorCodes.AUTH_PERM_001,
        `Para ver la vista previa con ${what} reales necesitas el permiso de ver ${what}.`,
      );
    }
  };
  if (ids.customer_id) requires(SAMPLE_CUSTOMER_PERMISSION, 'clientes', legacyCustomerPermissions);
  if (ids.order_id) requires(SAMPLE_ORDER_PERMISSION, 'órdenes');
}

/**
 * Permissions that read a real document of the store in the print
 * preview (`sample_document_id`) and list them (`:formatType/documents`): the
 * ones those endpoints took before the templates module. The module's own
 * `store:templates:*` permissions open the editor with the examples, not the
 * customers and amounts of real documents.
 */
export const REAL_PRINT_DOCUMENT_PERMISSIONS: readonly string[] = ['store:settings:read', 'store:settings:update', 'invoicing:read'];

/** Throws `AUTH_PERM_001` unless the person may see real documents in the print preview. */
export function assertRealPrintDocumentAccess(): void {
  const context = RequestContextService.getContext();
  if (context?.is_super_admin) return;
  const granted = new Set(context?.permissions ?? []);
  if (REAL_PRINT_DOCUMENT_PERMISSIONS.some((permission) => granted.has(permission))) return;
  throw new VendixHttpException(
    ErrorCodes.AUTH_PERM_001,
    'Para ver la vista previa con documentos reales necesitas el permiso de ver la configuración de la tienda o la facturación.',
  );
}

@Injectable()
export class TemplateSampleDataService {
  constructor(private readonly tokens: TemplateTokenResolver) {}

  /** `{ values }` keyed by the catalog token (`customer.first_name`, `order.total`…). */
  async sample(dto: SampleTemplateVariablesDto): Promise<{ values: Record<string, string> }> {
    const context = RequestContextService.getContext();
    if (!context?.is_super_admin && !canAccessTemplatesChannel(context?.permissions ?? [], dto.channel, 'read')) {
      throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);
    }
    // Same answer as every other templates endpoint without a store (403).
    const { storeId } = requireTemplatesStoreScope();

    assertRealSampleDataAccess(dto);

    const real: Record<string, unknown> = {};
    if (dto.customer_id || dto.order_id) {
      if (dto.order_id) await this.tokens.assertOrderOfStore(storeId, dto.order_id);
      Object.assign(
        real,
        await this.tokens.resolve(storeId, { customer_id: dto.customer_id, order_id: dto.order_id }),
      );
    }

    const catalog = dto.channel === 'email' ? buildEmailVariableCatalog() : buildWhatsappVariableCatalog();
    const values: Record<string, string> = {};
    for (const group of catalog.groups) {
      for (const variable of group.variables) {
        // The data root is the key's own (`order.payment_method` is listed under «Pago»).
        const dot = variable.key.indexOf('.');
        const value = (real[variable.key.slice(0, dot)] as Record<string, unknown> | undefined)?.[
          variable.key.slice(dot + 1)
        ];
        values[variable.key] = value !== undefined && value !== null && String(value) !== '' ? String(value) : variable.sample;
      }
    }
    return { values };
  }
}
