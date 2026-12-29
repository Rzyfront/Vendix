import type { StorePrismaService } from '../../../prisma/services/store-prisma.service';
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

/** ¿La tienda espera a que la transferencia llegue al banco antes de cerrar la venta? */
export async function waitsForTransfer(
  prisma: Pick<StorePrismaService, 'store_settings'>,
  storeId: number,
): Promise<boolean> {
  const row = await prisma.store_settings.findFirst({ where: { store_id: storeId }, select: { settings: true } });
  const settings = row?.settings as { transfer_verification?: unknown } | null | undefined;
  return resolveTransferVerification(settings?.transfer_verification).on_charge === 'wait';
}
