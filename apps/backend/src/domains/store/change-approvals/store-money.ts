import type { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import type { SettingsService } from '../settings/settings.service';

/** Escribe valores en la moneda de la tienda en contexto. `exact`: con sus centavos. */
export async function storeMoney(
  settings: Pick<SettingsService, 'getStoreCurrency'>,
  prisma: Pick<GlobalPrismaService, 'currencies'>,
  exact = false,
): Promise<(value: number) => string> {
  const code = await settings.getStoreCurrency();
  const currency = await prisma.currencies.findUnique({
    where: { code },
    select: { symbol: true, decimal_places: true },
  });
  const symbol = currency?.symbol ?? '$';
  const decimals = currency?.decimal_places ?? 2;
  return (value) => {
    const digits = exact && !Number.isInteger(value) ? Math.max(decimals, 2) : decimals;
    return `${value < 0 ? '-' : ''}${symbol}${Math.abs(value).toLocaleString('es-CO', {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    })}`;
  };
}
