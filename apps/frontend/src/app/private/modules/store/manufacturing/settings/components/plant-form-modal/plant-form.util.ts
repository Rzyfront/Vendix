import {
  CreateManufacturingPlantDto,
  ManufacturingPlant,
  PlantProduct,
  UpdateManufacturingPlantDto,
} from '../../../interfaces';

/** Raw values of the plant form (selectors may hand back strings or ''). */
export interface PlantFormValue {
  name: string;
  /** QUI-1532 — short code (optional). */
  code?: string;
  input_location_id: number | string | null;
  output_location_id: number | string | null;
  manager_user_id: number | string | null;
  /** QUI-1013 fase 2 — people with access to the plant (optional). */
  user_ids?: (number | string)[];
  /** QUI-1532 — what the plant makes; `null` until the list loads (never sent). */
  product_ids?: (number | string)[] | null;
}

/** Roles that assign people to plants (backend `PRIVILEGED_ROLES`, QUI-1013 r1). */
export const PLANT_USER_ADMIN_ROLES: readonly string[] = ['owner', 'admin', 'super_admin'];

/** A positive integer id, or `null` for an empty / invalid selection. */
export function toId(value: number | string | null | undefined): number | null {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/** Form values for a new plant, or for editing `plant`. */
export function plantFormValue(plant: ManufacturingPlant | null): PlantFormValue {
  return {
    name: plant?.name ?? '',
    code: plant?.code ?? '',
    input_location_id: plant?.input_location_id ?? null,
    output_location_id: plant?.output_location_id ?? null,
    manager_user_id: plant?.manager_user_id ?? null,
    user_ids: (plant?.users ?? []).map((u) => u.id),
    product_ids: null,
  };
}

/** The server keeps codes in upper case; empty is no code. */
const toCode = (value: string | null | undefined): string | null =>
  value?.trim().toUpperCase() || null;

/** What the plant makes today, from the list of products of the store. */
export function plantProductIds(
  plant: { id: number } | null,
  products: readonly PlantProduct[],
): number[] {
  return plant ? products.filter((p) => p.production_plant_id === plant.id).map((p) => p.id) : [];
}

/** Options of «Qué produce»; a product another plant makes says which one. */
export function plantProductOptions(
  plantId: number | null,
  products: readonly PlantProduct[],
  plants: readonly { id: number; name: string }[],
): Array<{ value: number; label: string; description?: string }> {
  const names = new Map(plants.map((p) => [p.id, p.name]));
  return products.map(({ id, name, production_plant_id: owner }) => ({
    value: id,
    label: name,
    ...(owner != null && owner !== plantId && names.has(owner) && { description: names.get(owner) }),
  }));
}

/** Selected ids: valid, unique and sorted. */
export function toIds(values: (number | string)[] | null | undefined): number[] {
  const ids = (values ?? []).map((v) => toId(v)).filter((id): id is number => id != null);
  return [...new Set(ids)].sort((a, b) => a - b);
}

/** What is missing to save the plant, or `null` when the form is complete. */
export function plantFormError(value: PlantFormValue): string | null {
  if (!value.name.trim()) return 'Escribe el nombre de la planta';
  if (value.name.trim().length > 100) return 'El nombre admite hasta 100 caracteres';
  if ((toCode(value.code) ?? '').length > 20) return 'El código admite hasta 20 caracteres';
  if (toId(value.input_location_id) == null) return 'Elige la bodega de insumos';
  if (toId(value.output_location_id) == null) return 'Elige la bodega de producto terminado';
  return null;
}

export function createPlantPayload(value: PlantFormValue): CreateManufacturingPlantDto {
  return {
    name: value.name.trim(),
    ...(toCode(value.code) && { code: toCode(value.code) }),
    input_location_id: toId(value.input_location_id)!,
    output_location_id: toId(value.output_location_id)!,
    manager_user_id: toId(value.manager_user_id),
    ...(toIds(value.user_ids).length > 0 && { user_ids: toIds(value.user_ids) }),
    ...(value.product_ids?.length && { product_ids: toIds(value.product_ids) }),
  };
}

/** Only the fields that changed: an edit never rewrites what the user did not touch. */
export function updatePlantPayload(
  plant: ManufacturingPlant,
  value: PlantFormValue,
  currentProductIds: readonly number[] = [],
): UpdateManufacturingPlantDto {
  const dto: UpdateManufacturingPlantDto = {};
  const name = value.name.trim();
  const input = toId(value.input_location_id);
  const output = toId(value.output_location_id);
  const manager = toId(value.manager_user_id);
  if (name !== plant.name) dto.name = name;
  const code = toCode(value.code);
  if (code !== (plant.code ?? null)) dto.code = code;
  if (input != null && input !== plant.input_location_id) dto.input_location_id = input;
  if (output != null && output !== plant.output_location_id) dto.output_location_id = output;
  if (manager !== (plant.manager_user_id ?? null)) dto.manager_user_id = manager;
  const users = toIds(value.user_ids);
  const current = toIds((plant.users ?? []).map((u) => u.id));
  if (users.join(',') !== current.join(',')) dto.user_ids = users;
  if (value.product_ids) {
    const products = toIds(value.product_ids);
    if (products.join(',') !== toIds([...currentProductIds]).join(',')) dto.product_ids = products;
  }
  return dto;
}

/** "Nombre Apellido" of the plant manager, or `null`. */
export function managerName(
  manager: { first_name?: string | null; last_name?: string | null } | null | undefined,
): string | null {
  if (!manager) return null;
  const name = [manager.first_name, manager.last_name].filter(Boolean).join(' ').trim();
  return name || null;
}

/** QUI-1532 — card of the plant: «8 productos · 3 personas» («todo el equipo» when nobody is assigned). */
export function plantCountsLabel(products: number, users: number): string {
  const made = products === 1 ? '1 producto' : `${Math.max(products, 0)} productos`;
  const team = users <= 0 ? 'todo el equipo' : users === 1 ? '1 persona' : `${users} personas`;
  return `${made} · ${team}`;
}
