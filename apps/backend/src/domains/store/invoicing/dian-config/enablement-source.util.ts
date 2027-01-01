import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { analyzeTestSetWait, looksLikeVerdict } from './test-set-wait.util';

type UnscopedPrisma = Pick<StorePrismaService, 'withoutScope'>;

export interface EnablementTarget {
  id: number;
  nit: string;
  nit_dv: string | null;
  software_id: string;
  configuration_type: any;
}

const onlyDigits = (value?: string | null): string =>
  (value ?? '').replace(/\D/g, '');

function evidenceHasPassed(record: unknown): boolean {
  if (!looksLikeVerdict(record)) return false;
  const data = record as Record<string, any>;
  return data?.dian_response?.success === true || data?.success === true;
}

/**
 * QUI-1515: Super Admin activa su documento soporte con un interruptor
 * (`VendorSupportFiscalService.patchConfig`) cuando el portal de la DIAN ya lo
 * muestra «Habilitado», así que esa fila emite en producción sin evidencia de un
 * set enviado desde Vendix. Ese registro vale como habilitación solo para la fila
 * propia de la plataforma y mientras ningún set suyo lo contradiga. Los demás
 * carriles, y la nómina de la plataforma, exigen el set aprobado para llegar a
 * producción: ahí la falta de evidencia sí es una alarma.
 */
function isPlatformSupportDocumentInProduction(config: {
  store_id: number | null;
  configuration_type: string;
  environment: string;
  enablement_status: string;
  enablement_evidence: unknown;
  last_test_result: unknown;
  organization: { is_platform: boolean } | null;
}): boolean {
  return (
    config.organization?.is_platform === true &&
    config.store_id === null &&
    config.configuration_type === 'support_document' &&
    config.environment === 'production' &&
    config.enablement_status === 'enabled' &&
    !looksLikeVerdict(config.enablement_evidence) &&
    !['processing', 'stalled', 'rejected'].includes(
      analyzeTestSetWait(config.last_test_result).state,
    )
  );
}

/**
 * Busca (SOLO lectura, cruzando tenants a propósito) la configuración cuya
 * habilitación puede heredarse. Única definición para la oferta de herencia, la
 * herencia misma y la guarda del set de pruebas. Trae datos de OTRO tenant: el
 * llamador decide qué exponer.
 */
export async function findEnablementSource(
  prisma: UnscopedPrisma,
  target: EnablementTarget,
) {
  const digits = onlyDigits(target.nit);
  const software_id = (target.software_id ?? '').trim();
  if (!digits || !software_id) return null;

  const raw = (target.nit ?? '').trim();
  const dv = (target.nit_dv ?? '').trim();
  const nit_variants = Array.from(
    new Set([
      raw,
      digits,
      ...(dv ? [`${digits}-${dv}`, `${digits}${dv}`] : []),
    ]),
  );

  const candidates = await prisma.withoutScope().dian_configurations.findMany({
    where: {
      id: { not: target.id },
      nit: { in: nit_variants },
      software_id,
      configuration_type: target.configuration_type,
      operation_mode: 'own_software',
      enablement_status: { in: ['enabled', 'test_set_passed'] },
    },
    select: {
      id: true,
      store_id: true,
      organization: { select: { is_platform: true } },
      nit: true,
      nit_dv: true,
      software_id: true,
      software_pin_encrypted: true,
      configuration_type: true,
      environment: true,
      enablement_status: true,
      enablement_evidence: true,
      last_test_result: true,
      enablement_inherited_from_id: true,
      test_set_id: true,
    },
    take: 50,
  });

  const rank = (c: (typeof candidates)[number]) =>
    c.enablement_status === 'enabled' && c.environment === 'production'
      ? 0
      : c.enablement_status === 'enabled'
        ? 1
        : 2;

  const eligible = candidates
    .filter(
      (c) =>
        onlyDigits(c.nit) === digits &&
        (c.software_id ?? '').trim() === software_id &&
        (evidenceHasPassed(c.enablement_evidence) ||
          isPlatformSupportDocumentInProduction(c)),
    )
    .sort(
      (a, b) =>
        rank(a) - rank(b) ||
        Number(a.enablement_inherited_from_id !== null) -
          Number(b.enablement_inherited_from_id !== null) ||
        a.id - b.id,
    );

  const source = eligible[0];
  if (!source) return null;
  return {
    ...source,
    /** En qué se apoya la habilitación; queda en la auditoría de la herencia. */
    proof: evidenceHasPassed(source.enablement_evidence)
      ? ('test_set' as const)
      : ('production_activation' as const),
  };
}

/**
 * Habilitaciones cuyo set se frena si la DIAN ya lo aprobó en otra
 * configuración. La factura de venta queda fuera a propósito (QUI-1428): su set
 * no cambia de comportamiento.
 */
const GUARDED_CONFIGURATION_TYPES = ['support_document', 'payroll'];

/**
 * No deja enviar el set de pruebas cuando la habilitación se puede heredar.
 *
 * La DIAN cierra el set por NIT + software al aprobarlo, y `isTestSetClosedByDian`
 * solo ve el estado de la propia configuración: una tienda demo sigue en
 * `not_started` y perdería cada consecutivo enviado.
 *
 * No compara el PIN: con el PIN equivocado el set sigue cerrado ante la DIAN, y
 * el error del PIN lo da la herencia.
 */
export async function assertTestSetNotInheritable(
  prisma: UnscopedPrisma,
  config: EnablementTarget & {
    operation_mode: string | null;
    enablement_status: string | null;
    enablement_inherited_from_id: number | null;
  },
): Promise<void> {
  const can_inherit =
    GUARDED_CONFIGURATION_TYPES.includes(config.configuration_type) &&
    config.operation_mode === 'own_software' &&
    config.enablement_inherited_from_id === null &&
    (config.enablement_status === 'not_started' ||
      config.enablement_status === 'testing');
  if (!can_inherit) return;
  if (!(await findEnablementSource(prisma, config))) return;

  throw new VendixHttpException(
    ErrorCodes.DIAN_TEST_SET_ALREADY_APPROVED,
    'La DIAN ya aprobó el set de pruebas de este software para este NIT, así que no se envió nada. ' +
      'Usa «Heredar habilitación» en la configuración DIAN de la tienda en lugar de repetirlo.',
    { dian_configuration_id: config.id },
  );
}
