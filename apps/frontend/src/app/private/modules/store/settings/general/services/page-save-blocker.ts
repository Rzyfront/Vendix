// QUI-1196 · Rule of the page's «Guardar Cambios» while notice flows save.

/**
 * Why «Guardar Cambios» of the page must wait, or `null`: a flow list that may
 * be old, or flow saves still on their way (the page would send an old value
 * of a setting the flow keeps).
 */
export function pageSaveBlocker(flowsStale: boolean, flowSavesInFlight: number): string | null {
  if (flowsStale) {
    return 'Vuelve a cargar los avisos de Notificaciones antes de guardar: lo que se ve puede estar desactualizado.';
  }
  if (flowSavesInFlight > 0) {
    return 'Espera a que termine de guardarse el aviso que acabas de cambiar y vuelve a pulsar «Guardar Cambios».';
  }
  return null;
}
