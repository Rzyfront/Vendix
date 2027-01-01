/** Lo que hay que traer de cada sede para saber si cuenta. */
export const PROGRAM_STORE = { store_id: true, active: true, left_at: true } as const;

interface ProgramStore {
  store_id: number;
  active: boolean;
  left_at: Date | null;
}

/**
 * La sede ve las tarjetas y entrega sus premios: sigue en el programa, o lo tuvo hasta el
 * último día (al abrir otra tarjeta, la salida queda anotada con esa fecha). Una que se
 * retiró antes no. Para sumar sellos, activar tarjetas o compartir hace falta `active`.
 * En SQL está en `reward-variant.guard.ts` y en `loyalty-notice-planner.service.ts`.
 */
export const keepsRewards = (
  { active, left_at }: Pick<ProgramStore, 'active' | 'left_at'>,
  ends_at: Date | null,
): boolean => active || (left_at != null && ends_at != null && left_at >= ends_at);

/** Las sedes que cuentan para ver las tarjetas del programa y entregar sus premios. */
export const rewardStores = (program: { ends_at: Date | null; stores: ProgramStore[] }): number[] =>
  program.stores.filter((row) => keepsRewards(row, program.ends_at)).map((row) => row.store_id);
