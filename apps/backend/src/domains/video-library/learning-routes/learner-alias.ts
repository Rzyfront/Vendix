import { randomInt } from 'crypto';

/** Animales, plantas y paisajes de la región: ninguno sirve para burlarse de alguien. */
export const ALIAS_WORDS = [
  'Colibrí', 'Jaguar', 'Orquídea', 'Tucán', 'Cóndor', 'Guacamaya', 'Delfín', 'Mariposa',
  'Quetzal', 'Turpial', 'Nutria', 'Ceiba', 'Girasol', 'Frailejón', 'Guayacán', 'Cocuyo',
  'Tortuga', 'Ballena', 'Halcón', 'Águila', 'Lince', 'Puma', 'Venado', 'Flamenco',
  'Garza', 'Pelícano', 'Libélula', 'Coral', 'Bromelia', 'Heliconia', 'Azalea', 'Jazmín',
  'Magnolia', 'Lavanda', 'Araucaria', 'Samán', 'Palma', 'Bambú', 'Río', 'Páramo',
  'Volcán', 'Laguna', 'Arrecife', 'Cascada', 'Nevado', 'Sendero', 'Brisa', 'Aurora',
  'Cometa', 'Lucero', 'Planeta', 'Faro', 'Velero', 'Horizonte', 'Alondra', 'Gaviota',
  'Canario', 'Mirlo', 'Oropéndola', 'Manatí',
] as const;

/**
 * Alias al azar («Tucán 361»). No recibe nada de la persona ni de la tienda: no hay
 * forma de llegar de un alias a un id. Con más cifras cuando los cortos se repiten.
 */
export function randomAlias(digits = 3): string {
  const word = ALIAS_WORDS[randomInt(ALIAS_WORDS.length)];
  return `${word} ${randomInt(10 ** (digits - 1), 10 ** digits)}`;
}
