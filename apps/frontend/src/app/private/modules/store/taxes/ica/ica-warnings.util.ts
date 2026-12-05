export interface IcaReportWarning {
  code: string;
  store_name?: string | null;
  municipality_code?: string | null;
}

/**
 * Readable Spanish text for an ICA report warning. Never includes internal
 * ids: only the store name when the backend provides it.
 */
export function describeIcaWarning(warning: IcaReportWarning): string {
  const store = warning.store_name ? ` (${warning.store_name})` : '';
  switch (warning.code) {
    case 'ICA_RATE_NOT_CONFIGURED':
      return `No hay una tarifa ICA configurada para el municipio y la actividad de la tienda${store}. El ICA de esta tienda no se calculó y no se incluye en los totales.`;
    case 'ICA_SIMPLE_REGIME':
      return `La tienda${store} pertenece al Régimen Simple de Tributación: el ICA se integra al impuesto unificado SIMPLE y no se declara de forma independiente.`;
    case 'ICA_STORE_UNAVAILABLE':
      return `No se pudo generar el reporte ICA de una tienda${store}. Los totales no la incluyen.`;
    default:
      return `Aviso del reporte ICA${store}.`;
  }
}
