import type { dian_configurations } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { isTestSetClosedByDian } from '../note-phase-gate.util';
import type { DianTestSetRunOptions } from './dian-test-set-executor.interface';

/**
 * ¿El campo llegó vacío para BORRAR el identificador? Es la salida cuando se
 * pegó el de otro documento y el propio todavía no existe. Facturación conserva
 * «vacío no borra», y un set ya aprobado no pierde el suyo.
 */
export function clearsTestSetId(
  config: Pick<
    dian_configurations,
    'configuration_type' | 'environment' | 'enablement_status'
  >,
  test_set_id: string | null | undefined,
): boolean {
  return (
    (test_set_id === '' || test_set_id === null) &&
    !!config.configuration_type &&
    config.configuration_type !== 'invoicing' &&
    config.environment === 'test' &&
    !isTestSetClosedByDian(config.enablement_status)
  );
}

/**
 * Un identificador de set repetido en otro documento de la empresa enviaría
 * contra un set ajeno. Las pruebas de un solo documento no van a ningún set.
 */
export async function assertOwnTestSetId(
  prisma: StorePrismaService,
  config: Pick<
    dian_configurations,
    'id' | 'organization_id' | 'test_set_id' | 'configuration_type'
  >,
  options: Pick<DianTestSetRunOptions, 'smoke' | 'validate_only'> = {},
): Promise<void> {
  if (!config.test_set_id || options.smoke || options.validate_only) return;
  const other = await prisma.withoutScope().dian_configurations.findFirst({
    where: {
      id: { not: config.id },
      organization_id: config.organization_id,
      test_set_id: { equals: config.test_set_id, mode: 'insensitive' },
      configuration_type: { not: config.configuration_type },
    },
    select: { id: true },
  });
  if (!other) return;
  throw new VendixHttpException(
    ErrorCodes.DIAN_SUPPORT_SET_005,
    'Este identificador del set de pruebas también está en otro documento electrónico de la empresa, y cada documento tiene el suyo. Compáralos con el portal de la DIAN y corrige el equivocado. Si es el de documento soporte o el de nómina y todavía no tienes el correcto, borra el campo y guarda. No se envió nada ni se gastó numeración.',
    { dian_configuration_id: config.id },
  );
}
