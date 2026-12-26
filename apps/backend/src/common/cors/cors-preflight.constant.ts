/**
 * Segundos que el navegador puede recordar la verificación CORS de una
 * dirección, en vez de repetirla (~100 ms) antes de cada consulta. 2 horas es
 * el máximo que respeta Chrome. Solo se recuerda el permiso de preguntar: el
 * origen se vuelve a validar en cada respuesta real.
 */
export const CORS_PREFLIGHT_MAX_AGE_SECONDS = 7200;
