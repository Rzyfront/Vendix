import { RequestContextService } from '@common/context/request-context.service';
import {
  assertPlantAccess,
  canAccessPlant,
  isPlantAccessUnrestricted,
  isPrivilegedCaller,
  plantAccessWhere,
  resolvePlantAccess,
} from './plant-access.util';

/** QUI-1013 fase 2 — who sees which plants. */
describe('plant-access.util', () => {
  const reader = (rows: Array<{ plant_id: number }>) => ({
    manufacturing_plant_users: { findMany: jest.fn().mockResolvedValue(rows) },
  });
  const operator = { user_id: 42, store_id: 1, roles: ['employee'] };

  afterEach(() => jest.restoreAllMocks());

  it('operario con asignaciones: queda restringido a sus plantas (únicas y ordenadas)', async () => {
    const db = reader([{ plant_id: 3 }, { plant_id: 1 }, { plant_id: 3 }]);
    await expect(resolvePlantAccess(db, operator)).resolves.toEqual({
      restricted: true,
      plantIds: [1, 3],
    });
    expect(db.manufacturing_plant_users.findMany).toHaveBeenCalledWith({
      where: { store_id: 1, user_id: 42 },
      select: { plant_id: true },
    });
  });

  it('usuario sin asignación: ve todas (comportamiento anterior)', async () => {
    await expect(resolvePlantAccess(reader([]), operator)).resolves.toEqual({ restricted: false });
  });

  it.each([
    ['owner', { roles: ['owner'] }],
    ['admin', { roles: ['admin'] }],
    ['super_admin', { roles: ['super_admin'] }],
    ['is_owner', { roles: [], is_owner: true }],
    ['is_super_admin', { roles: [], is_super_admin: true }],
  ])('%s ve todas aunque tenga asignaciones, sin leerlas', async (_label, over) => {
    const db = reader([{ plant_id: 2 }]);
    await expect(resolvePlantAccess(db, { ...operator, ...over })).resolves.toEqual({
      restricted: false,
    });
    expect(db.manufacturing_plant_users.findMany).not.toHaveBeenCalled();
  });

  it('sin usuario o tienda en contexto (jobs, listeners) no filtra', () => {
    expect(isPlantAccessUnrestricted(undefined)).toBe(true);
    expect(isPlantAccessUnrestricted({ store_id: 1 })).toBe(true);
    expect(isPlantAccessUnrestricted({ user_id: 42 })).toBe(true);
  });

  it('por defecto lee el contexto de la petición', async () => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue(operator as any);
    await expect(resolvePlantAccess(reader([{ plant_id: 5 }]))).resolves.toEqual({
      restricted: true,
      plantIds: [5],
    });
  });

  it('restringido: solo sus plantas; nunca una orden o sesión sin planta', () => {
    const access = { restricted: true as const, plantIds: [2] };
    expect(canAccessPlant(access, 2)).toBe(true);
    expect(canAccessPlant(access, 1)).toBe(false);
    expect(canAccessPlant(access, null)).toBe(false);
    expect(() => assertPlantAccess(access, 1)).toThrow(
      expect.objectContaining({ errorCode: 'MFG_PLANT_ACCESS_DENIED' }),
    );
    expect(() => assertPlantAccess(access, 2)).not.toThrow();
    expect(plantAccessWhere(access)).toEqual({ plant_id: { in: [2] } });
    expect(plantAccessWhere(access, 'id')).toEqual({ id: { in: [2] } });
  });

  it('sin restricción: todo pasa y el filtro es vacío', () => {
    const access = { restricted: false as const };
    expect(canAccessPlant(access, null)).toBe(true);
    expect(() => assertPlantAccess(access, 9)).not.toThrow();
    expect(plantAccessWhere(access)).toEqual({});
  });

  it('QUI-1013 r1: una sola lista de roles privilegiados (dueño/admin), también por las banderas del contexto', () => {
    for (const roles of [['owner'], ['admin'], ['super_admin']]) {
      expect(isPrivilegedCaller({ ...operator, roles })).toBe(true);
    }
    expect(isPrivilegedCaller({ ...operator, is_owner: true })).toBe(true);
    expect(isPrivilegedCaller({ ...operator, is_super_admin: true })).toBe(true);
    expect(isPrivilegedCaller(operator)).toBe(false);
    expect(isPrivilegedCaller(null)).toBe(false);
    // Without a user the plant filter is off, but that is not «privileged».
    expect(isPlantAccessUnrestricted({ roles: ['employee'] })).toBe(true);
  });
});
