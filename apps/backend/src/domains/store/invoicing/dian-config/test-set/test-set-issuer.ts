import type { dian_configurations } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { RequestContextService } from '../../../../../common/context/request-context.service';
import {
  computeNitDv,
  normalizeNit,
} from '../../../../../common/utils/nit.util';
import {
  DEFAULT_STORE_TIMEZONE,
  resolveStoreTimezone,
} from '../../../../../common/utils/store-timezone.util';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import type { DianIssuerData } from '../../providers/dian-direct/interfaces/dian-config.interface';
import { resolveIssuerFiscalIdentity } from '../../utils/fiscal-issuer.util';

const BILLING_ADDRESS = {
  orderBy: [{ is_primary: 'desc' as const }, { id: 'asc' as const }],
  take: 1,
};

/**
 * Quien expide los documentos del set, con las mismas fuentes que la emisión
 * real: identidad fiscal de la tienda, de la organización o de la plataforma.
 * Corta si su NIT no es el de la configuración, antes de reservar numeración.
 */
export async function resolveTestSetIssuer(
  prisma: StorePrismaService,
  config: dian_configurations,
): Promise<{ issuer: DianIssuerData; timezone: string }> {
  const context = RequestContextService.getContext();
  if (!context) {
    throw new VendixHttpException(
      ErrorCodes.DIAN_CONFIG_001,
      'No request context',
    );
  }

  const entity = await prisma.withoutScope().accounting_entities.findFirst({
    where: { id: config.accounting_entity_id },
    select: {
      name: true,
      legal_name: true,
      fiscal_scope: true,
      organization: {
        include: {
          organization_settings: true,
          addresses: { where: { type: 'billing' }, ...BILLING_ADDRESS },
        },
      },
      store: {
        include: {
          store_settings: true,
          addresses: {
            // Sin las de clientes, que llevan el mismo `store_id`.
            where: { type: 'billing', user_id: null },
            ...BILLING_ADDRESS,
          },
        },
      },
    },
  });

  const by_store = entity?.fiscal_scope === 'STORE';
  const store_settings = entity?.store?.store_settings?.settings;
  const org_settings =
    entity?.organization?.organization_settings?.settings;
  const settings = (
    by_store ? (store_settings ?? org_settings) : (org_settings ?? store_settings)
  ) as Record<string, unknown> | undefined;
  const address = by_store
    ? entity?.store?.addresses?.[0]
    : entity?.organization?.addresses?.[0];

  const issuer = resolveIssuerFiscalIdentity({
    nit: config.nit,
    config_name: config.name,
    fiscal_data: (settings?.fiscal_data ?? null) as Record<
      string,
      unknown
    > | null,
    entity,
    organization: entity?.organization,
    address: address ?? null,
    email: entity?.organization?.email,
  });
  assertSameNit(config, issuer.nit);

  return {
    issuer,
    timezone: context.store_id
      ? await resolveStoreTimezone(prisma, context.store_id)
      : DEFAULT_STORE_TIMEZONE,
  };
}

function assertSameNit(config: dian_configurations, raw_issuer: string): void {
  const config_nit = normalizeNit(config.nit).number;
  const issuer_nit = normalizeNit(raw_issuer).number;
  const same =
    config_nit === issuer_nit ||
    config_nit === issuer_nit + computeNitDv(issuer_nit) ||
    issuer_nit === config_nit + computeNitDv(config_nit);
  if (!config_nit || same) return;
  throw new VendixHttpException(
    ErrorCodes.DIAN_TEST_SET_009,
    `El NIT del emisor (${issuer_nit}) no coincide con el NIT de la configuración DIAN (${config_nit}). ` +
      'Corrige el número en Operación fiscal → Identidad legal antes de enviar el set de pruebas. ' +
      'No se reservó numeración.',
    { dian_configuration_id: config.id, issuer_nit, config_nit },
  );
}
