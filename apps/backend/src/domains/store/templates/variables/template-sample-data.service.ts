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
        const field = variable.key.slice(group.key.length + 1);
        const value = (real[group.key] as Record<string, unknown> | undefined)?.[field];
        values[variable.key] = value !== undefined && value !== null && String(value) !== '' ? String(value) : variable.sample;
      }
    }
    return { values };
  }
}
