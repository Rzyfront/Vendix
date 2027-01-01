import {
  DIAN_DEPARTMENTS,
  type DianMunicipality,
  listDianMunicipalities,
} from '../providers/dian-direct/constants/dian-geography';

/** Alias de departamento (ya normalizados con `geoKey`) → código DANE. */
const DEPARTMENT_ALIASES: Readonly<Record<string, string>> = {
  bogota: '11',
  'distrito capital': '11',
  'bogota distrito capital': '11',
  valle: '76',
  'norte santander': '54',
  'san andres': '88',
  'archipielago de san andres providencia y santa catalina': '88',
  guajira: '44',
};

/**
 * Nombre geográfico → clave comparable: sin tildes, minúsculas, sin
 * puntuación y sin el sufijo «D.C.» (la lista DIAN escribe «Bogotá, D.c.»).
 */
export function geoKey(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    // «D.C.» termina en punto: sin esto el sufijo queda con un espacio detrás.
    .trim()
    .replace(/ (d c|dc|distrito capital)$/, '')
    .replace(/^(municipio|ciudad) de /, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function departmentCodeOf(department: string): string | null {
  const key = geoKey(department).replace(/^departamento (de |del )?/, '');
  if (!key) return null;
  if (DEPARTMENT_ALIASES[key]) return DEPARTMENT_ALIASES[key];
  for (const [code, name] of Object.entries(DIAN_DEPARTMENTS)) {
    if (geoKey(name) === key) return code;
  }
  return null;
}

/** Coincidencia ÚNICA por nombre normalizado (y departamento si se leyó). */
export function matchMunicipalityByName(
  city: string,
  department: string | null,
): DianMunicipality | null {
  const cityKey = geoKey(city);
  if (!cityKey) return null;
  let candidates = listDianMunicipalities().filter(
    (m) => geoKey(m.name) === cityKey,
  );
  if (department) {
    const departmentCode = departmentCodeOf(department);
    // Un departamento leído pero desconocido no autoriza a elegir.
    if (!departmentCode) return null;
    candidates = candidates.filter((m) => m.department_code === departmentCode);
  }
  return candidates.length === 1 ? candidates[0] : null;
}
