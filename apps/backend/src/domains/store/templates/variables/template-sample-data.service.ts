import { Injectable } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { TemplateTokenResolver } from '../../template-flows/template-token-resolver.service';
import { canAccessTemplatesChannel } from '../templates-permissions.constant';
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
 * r4 H5 / r5 H2 · real data of a customer or an order is read with the
 * permission of that data, not only with the templates one: holding a template
 * permission must not open every customer's contact data by id. Throws
 * `AUTH_PERM_001` before anything is read. Shared by the message sample, the
 * e-mail preview and the e-mail test send.
 */
export function assertRealSampleDataAccess(ids: { customer_id?: number | null; order_id?: number | null }): void {
  if (!ids.customer_id && !ids.order_id) return;
  const context = RequestContextService.getContext();
  const granted = new Set(context?.permissions ?? []);
  const requires = (permission: string, what: string) => {
    if (!context?.is_super_admin && !granted.has(permission)) {
      throw new VendixHttpException(
        ErrorCodes.AUTH_PERM_001,
        `Para ver la vista previa con ${what} reales necesitas el permiso de ver ${what}.`,
      );
    }
  };
  if (ids.customer_id) requires(SAMPLE_CUSTOMER_PERMISSION, 'clientes');
  if (ids.order_id) requires(SAMPLE_ORDER_PERMISSION, 'órdenes');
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
    const storeId = context?.store_id;
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);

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
