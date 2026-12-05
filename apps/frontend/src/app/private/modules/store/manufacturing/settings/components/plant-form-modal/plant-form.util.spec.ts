import { ManufacturingPlant } from '../../../interfaces';
import {
  createPlantPayload,
  managerName,
  plantFormError,
  plantFormValue,
  productCountLabel,
  toId,
  toUserIds,
  userCountLabel,
  updatePlantPayload,
} from './plant-form.util';

/** QUI-1013 — the "Nueva planta / Editar planta" form. */
describe('plant-form.util (QUI-1013)', () => {
  const saved: ManufacturingPlant = {
    id: 4,
    store_id: 1,
    name: 'Camisas',
    input_location_id: 11,
    output_location_id: 12,
    manager_user_id: 7,
    is_active: true,
  };

  it('starts empty for a new plant and with the saved values when editing', () => {
    expect(plantFormValue(null)).toEqual({
      name: '',
      input_location_id: null,
      output_location_id: null,
      manager_user_id: null,
      user_ids: [],
    });
    expect(plantFormValue(saved)).toEqual({
      name: 'Camisas',
      input_location_id: 11,
      output_location_id: 12,
      manager_user_id: 7,
      user_ids: [],
    });
  });

  it('asks for the name and both locations; the manager is optional', () => {
    const ok = { name: 'Pantalones', input_location_id: 11, output_location_id: '12', manager_user_id: '' };
    expect(plantFormError(ok)).toBeNull();
    expect(plantFormError({ ...ok, name: '   ' })).toBe('Escribe el nombre de la planta');
    expect(plantFormError({ ...ok, name: 'x'.repeat(101) })).toBe('El nombre admite hasta 100 caracteres');
    expect(plantFormError({ ...ok, input_location_id: null })).toBe('Elige la bodega de insumos');
    expect(plantFormError({ ...ok, output_location_id: '' })).toBe('Elige la bodega de producto terminado');
  });

  it('creates with numeric ids, a trimmed name and no manager when none is chosen', () => {
    expect(
      createPlantPayload({ name: ' Zapatos ', input_location_id: '11', output_location_id: 12, manager_user_id: '' }),
    ).toEqual({ name: 'Zapatos', input_location_id: 11, output_location_id: 12, manager_user_id: null });
  });

  it('an edit sends only what changed', () => {
    expect(updatePlantPayload(saved, plantFormValue(saved))).toEqual({});
    expect(
      updatePlantPayload(saved, { ...plantFormValue(saved), name: 'Camisas premium', output_location_id: '13' }),
    ).toEqual({ name: 'Camisas premium', output_location_id: 13 });
  });

  it('clearing the manager sends null; a new manager sends its id', () => {
    expect(updatePlantPayload(saved, { ...plantFormValue(saved), manager_user_id: '' })).toEqual({
      manager_user_id: null,
    });
    expect(updatePlantPayload(saved, { ...plantFormValue(saved), manager_user_id: '9' })).toEqual({
      manager_user_id: 9,
    });
  });

  it('reads ids from the selectors and rejects anything else', () => {
    expect(toId('5')).toBe(5);
    expect(toId(5)).toBe(5);
    expect(toId('')).toBeNull();
    expect(toId(null)).toBeNull();
    expect(toId('0')).toBeNull();
    expect(toId('1.5')).toBeNull();
  });

  it('shows the manager by name', () => {
    expect(managerName({ first_name: 'Ana', last_name: 'Ríos' })).toBe('Ana Ríos');
    expect(managerName({ first_name: 'Ana', last_name: null })).toBe('Ana');
    expect(managerName(null)).toBeNull();
    expect(managerName({ first_name: null, last_name: null })).toBeNull();
  });

  it('shows how many products each plant makes', () => {
    expect(productCountLabel(0)).toBe('Sin productos asignados');
    expect(productCountLabel(1)).toBe('1 producto asignado');
    expect(productCountLabel(12)).toBe('12 productos asignados');
  });

  describe('QUI-1013 fase 2 — personas con acceso', () => {
    const withUsers: ManufacturingPlant = {
      ...saved,
      users: [
        { id: 9, first_name: 'Ana', last_name: 'Ruiz' },
        { id: 3, first_name: 'Luis', last_name: null },
      ],
      user_count: 2,
    };

    it('edits with the current people and sends user_ids only when the set changes', () => {
      expect(plantFormValue(withUsers).user_ids).toEqual([9, 3]);
      expect(updatePlantPayload(withUsers, { ...plantFormValue(withUsers), user_ids: ['3', 9] })).toEqual({});
      expect(updatePlantPayload(withUsers, { ...plantFormValue(withUsers), user_ids: [3] })).toEqual({
        user_ids: [3],
      });
      expect(updatePlantPayload(withUsers, { ...plantFormValue(withUsers), user_ids: [] })).toEqual({
        user_ids: [],
      });
    });

    it('creates with the chosen people; without people sends no user_ids', () => {
      const base = { name: 'Zapatos', input_location_id: 11, output_location_id: 12, manager_user_id: '' };
      expect(createPlantPayload({ ...base, user_ids: ['5', 2, 5] })).toEqual({
        name: 'Zapatos',
        input_location_id: 11,
        output_location_id: 12,
        manager_user_id: null,
        user_ids: [2, 5],
      });
      expect('user_ids' in createPlantPayload({ ...base, user_ids: [] })).toBe(false);
      expect(toUserIds(['x', 0, '4'])).toEqual([4]);
    });

    it('shows how many people have access', () => {
      expect(userCountLabel(0)).toBe('Todo el equipo tiene acceso');
      expect(userCountLabel(1)).toBe('1 persona con acceso');
      expect(userCountLabel(3)).toBe('3 personas con acceso');
    });
  });
});
