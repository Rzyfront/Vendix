import type { EChartsOption } from 'echarts';

/** Rosa de «Ventas por Canal» con su alto de escritorio (sin cambios). */
export const CHANNEL_ROSE_RADIUS: [number, number] = [30, 110];
export const CHANNEL_ROSE_CENTER: [string, string] = ['50%', '45%'];

/**
 * Por debajo de este alto el gráfico vive en la tarjeta acotada del celular
 * (máx. 35 % del alto visible, styles.scss). En computador y tableta el
 * gráfico mide al menos 320 px (400 px en Compacto) y la regla no aplica.
 */
export const CHANNEL_ROSE_SHORT_MAX_HEIGHT = 280;

/**
 * Gráfico bajo: el radio de 110 px fijos se saldría por arriba y taparía la
 * leyenda. Pasa a ser relativo (porcentaje de la mitad del lado menor), así la
 * rosa y sus etiquetas caben sobre la leyenda.
 *
 * La entrada sin `query` es la opción por defecto: ECharts no recupera la
 * opción base cuando una regla deja de cumplirse, así que al volver a crecer
 * (rotación a «Bitácora» y vuelta, girar el celular) se reaplica el radio fijo.
 */
export const CHANNEL_ROSE_SHORT_MEDIA: NonNullable<EChartsOption['media']> = [
  {
    option: { series: [{ radius: CHANNEL_ROSE_RADIUS, center: CHANNEL_ROSE_CENTER }] },
  },
  {
    query: { maxHeight: CHANNEL_ROSE_SHORT_MAX_HEIGHT },
    option: { series: [{ radius: ['14%', '68%'], center: ['50%', '44%'] }] },
  },
];
