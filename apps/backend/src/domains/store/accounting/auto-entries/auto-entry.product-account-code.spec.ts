import { AutoEntryService } from './auto-entry.service';

/**
 * S9 / D6 — Como administrador de tienda en Productos, quiero que la
 * subcuenta de ingreso que escribo para un producto o variante sea una cuenta
 * de ingreso (41/42, sin 4175 devoluciones), para que la venta no termine en
 * una cuenta de otro tipo (un activo o un gasto) sin que nadie lo note.
 */
describe('AutoEntryService.validateProductAccountCodes — regla de ingreso (S9)', () => {
  const build = (rows: any[]) => {
    const prisma = {
      chart_of_accounts: { findMany: jest.fn().mockResolvedValue(rows) },
    };
    const service = new AutoEntryService(
      prisma as any,
      {} as any,
      { findFiscalAccountingEntityId: jest.fn().mockResolvedValue(null) } as any,
      {} as any,
      {} as any,
    );
    return { service, prisma };
  };
  const row = (code: string, name: string) => ({
    code,
    name,
    is_active: true,
    accepts_entries: true,
  });

  it('acepta una auxiliar de ingreso 41 o 42', async () => {
    const { service } = build([row('413505', 'Venta de mercancías'), row('425050', 'Reintegro de otros costos')]);
    await expect(service.validateProductAccountCodes(1, ['413505', '425050'])).resolves.toBeUndefined();
  });

  it('rechaza una auxiliar postable que no es de ingreso, con el código PROD_ACCOUNT_CODE_TYPE_001', async () => {
    const { service } = build([row('110505', 'Caja general')]);
    const error: any = await service.validateProductAccountCodes(1, ['110505']).catch((e) => e);
    expect(error.errorCode).toBe('PROD_ACCOUNT_CODE_TYPE_001');
    expect(error.getResponse().message).toContain("La cuenta contable '110505' (Caja general) no es una cuenta de ingreso");
  });

  it('rechaza 4175 devoluciones en ventas', async () => {
    const { service } = build([row('417505', 'Devoluciones en ventas')]);
    const error: any = await service.validateProductAccountCodes(1, ['417505']).catch((e) => e);
    expect(error.errorCode).toBe('PROD_ACCOUNT_CODE_TYPE_001');
  });

  it('limpiar el campo sigue siendo válido y no consulta el plan', async () => {
    const { service, prisma } = build([]);
    await expect(service.validateProductAccountCodes(1, ['', null, undefined])).resolves.toBeUndefined();
    expect(prisma.chart_of_accounts.findMany).not.toHaveBeenCalled();
  });

  // r5 H2 — el formulario reenvía siempre account_code: un producto con una
  // cuenta anterior a la regla (p. ej. 110505) debe poder editarse en precio o
  // stock. Solo se juzga un código que cambia.
  it('no vuelve a juzgar el código ya guardado en el registro editado', async () => {
    const { service, prisma } = build([row('110505', 'Caja general')]);
    await expect(
      service.validateProductAccountCodes(1, ['110505'], { already_stored: ['110505'] }),
    ).resolves.toBeUndefined();
    expect(prisma.chart_of_accounts.findMany).not.toHaveBeenCalled();
  });

  it('un código nuevo distinto del guardado sí se juzga', async () => {
    const { service } = build([row('110510', 'Caja menor')]);
    const error: any = await service
      .validateProductAccountCodes(1, ['110510'], { already_stored: ['110505'] })
      .catch((e) => e);
    expect(error.errorCode).toBe('PROD_ACCOUNT_CODE_TYPE_001');
  });
});
