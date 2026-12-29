import type { TransferVerificationSettings } from '../settings/interfaces/store-settings.interface';

export const DEFAULT_ALERT_MINUTES = 10;

/** Sin guardar nada: cerrar la venta y alertar a los 10 minutos. */
export function resolveTransferVerification(saved: unknown): Required<TransferVerificationSettings> {
  const value = (saved ?? {}) as TransferVerificationSettings;
  const minutes = Number(value.alert_minutes);
  return {
    on_charge: value.on_charge === 'wait' ? 'wait' : 'close',
    alert_minutes: Number.isInteger(minutes) && minutes >= 1 && minutes <= 720 ? minutes : DEFAULT_ALERT_MINUTES,
  };
}
