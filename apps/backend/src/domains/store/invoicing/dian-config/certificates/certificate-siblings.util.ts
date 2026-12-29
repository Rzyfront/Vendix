interface CertificateOwner {
  id: number;
  organization_id: number;
  store_id: number | null;
  accounting_entity_id: number | null;
  nit: string;
  certificate_s3_key: string | null;
  certificate_fingerprint: string | null;
  certificate_kms_key_id: string | null;
}

export interface CertificateSibling {
  id: number;
  organization_id: number;
  store_id: number | null;
  accounting_entity_id: number | null;
  configuration_type: string;
  nit: string;
  certificate_s3_key: string | null;
  certificate_expiry: Date | null;
  certificate_fingerprint: string | null;
}

const onlyDigits = (value?: string | null): string =>
  String(value ?? '').replace(/\D/g, '');

/**
 * QUI-1451 · El certificado se carga una sola vez, lo suba la organización o lo
 * tramite Vendix: las demás configuraciones de la organización con el mismo NIT
 * que lo necesitan. Son las que no tienen, lo tienen vencido o usan el mismo que
 * se está reemplazando. Un certificado distinto y vigente no se toca. Solo filas de la organización: las de tienda conservan el suyo.
 */
export async function findCertificateSiblings(
  client: {
    dian_configurations: {
      findMany: (args: any) => PromiseLike<CertificateSibling[]>;
    };
  },
  config: CertificateOwner,
  new_s3_key: string,
): Promise<CertificateSibling[]> {
  if (config.store_id !== null || !config.accounting_entity_id) return [];
  const rows = await client.dian_configurations.findMany({
    where: {
      id: { not: config.id },
      organization_id: config.organization_id,
      store_id: null,
      accounting_entity_id: config.accounting_entity_id,
      certificate_kms_key_id: config.certificate_kms_key_id,
    },
    select: {
      id: true,
      organization_id: true,
      store_id: true,
      accounting_entity_id: true,
      configuration_type: true,
      nit: true,
      certificate_s3_key: true,
      certificate_expiry: true,
      certificate_fingerprint: true,
    },
  });
  const now = Date.now();
  return rows.filter((row) => {
    if (onlyDigits(row.nit) !== onlyDigits(config.nit)) return false;
    if (!row.certificate_s3_key) return true;
    if (row.certificate_expiry && row.certificate_expiry.getTime() <= now) {
      return true;
    }
    return (
      row.certificate_s3_key === new_s3_key ||
      row.certificate_s3_key === config.certificate_s3_key ||
      (row.certificate_fingerprint !== null &&
        row.certificate_fingerprint === config.certificate_fingerprint)
    );
  });
}
