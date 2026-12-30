import type { IconName } from '../../../../../shared/components/icon/icons.registry';
import {
  LEARNING_CONTENT_VERSION,
  type LearningBlock,
  type LearningIndustry,
  type LearningLayout,
  type LearningRole,
  type LearningSlideInput,
  type LearningTheme,
} from '../../../../../shared/learning-routes/learning-routes.contract';
import { newTextSlide, type RouteDoc } from './learning-route-doc';

/** Punto de partida de una ruta. Todo se puede cambiar después en el editor. */
export interface RouteStarter {
  id: string;
  name: string;
  description: string;
  icon: IconName;
  build(): Pick<RouteDoc, 'summary' | 'industries' | 'roles' | 'slides'>;
}

interface SlideSeed {
  name: string;
  eyebrow?: string;
  title: string;
  text?: string;
  list?: string[];
  ordered?: boolean;
  script: string;
  layout?: LearningLayout;
  theme?: LearningTheme;
}

function seedSlide(seed: SlideSeed): LearningSlideInput {
  const blocks: LearningBlock[] = [];
  if (seed.eyebrow) blocks.push({ id: 'antetitulo', type: 'eyebrow', text: seed.eyebrow });
  blocks.push({ id: 'titulo', type: 'title', text: seed.title });
  if (seed.text) blocks.push({ id: 'texto', type: 'text', text: seed.text });
  if (seed.list)
    blocks.push({ id: 'lista', type: 'list', items: seed.list, ...(seed.ordered && { ordered: true }) });
  return newTextSlide({
    title: seed.name,
    script: seed.script,
    layout: seed.layout ?? 'image_right',
    content: { version: LEARNING_CONTENT_VERSION, theme: seed.theme ?? 'brand_dark', blocks },
  });
}

function starter(
  meta: Pick<RouteStarter, 'id' | 'name' | 'description' | 'icon'>,
  summary: string,
  industries: LearningIndustry[],
  roles: LearningRole[],
  seeds: SlideSeed[],
): RouteStarter {
  return { ...meta, build: () => ({ summary, industries, roles, slides: seeds.map(seedSlide) }) };
}

export const ROUTE_STARTERS: readonly RouteStarter[] = [
  {
    id: 'blanco',
    name: 'En blanco',
    description: 'Una diapositiva para empezar de cero.',
    icon: 'square',
    build: () => ({ summary: '', industries: [], roles: [], slides: [newTextSlide({ title: 'Bienvenida' })] }),
  },
  starter(
    {
      id: 'meseros',
      name: 'Meseros de restaurante',
      description: 'Abrir la mesa, tomar el pedido y pasarlo a cocina.',
      icon: 'utensils',
    },
    'Lo que un mesero necesita para atender sus mesas con Vendix.',
    ['restaurant'],
    ['waiter'],
    [
      {
        name: 'Bienvenida',
        eyebrow: 'Ruta para meseros',
        title: 'Bienvenidos a la ruta de meseros con Vendix',
        text: 'En pocos minutos vas a tomar pedidos y manejar tus mesas.',
        script:
          '¡Hola! En pocos minutos vas a aprender a tomar pedidos y a manejar tus mesas con Vendix. Puedes pausar o devolverte cuando quieras.',
      },
      {
        name: 'Qué vas a aprender',
        title: 'Qué vas a aprender',
        list: ['Abrir una mesa', 'Tomar el pedido', 'Enviarlo a cocina', 'Entregar la cuenta'],
        script:
          'Vamos a ver cuatro cosas: abrir una mesa, tomar el pedido, enviarlo a cocina y entregar la cuenta.',
        layout: 'image_left',
        theme: 'surface',
      },
      {
        name: 'Tomar el pedido',
        eyebrow: 'Paso a paso',
        title: 'Toma el pedido en la mesa',
        list: ['Toca la mesa', 'Agrega los productos', 'Escribe las notas del cliente', 'Envía a cocina'],
        ordered: true,
        script:
          'Toca la mesa que vas a atender. Agrega los productos y escribe las notas del cliente, por ejemplo: sin cebolla. Cuando esté listo, envía el pedido a cocina.',
      },
      {
        name: 'Repaso',
        title: 'Antes de enviar, revisa',
        list: ['La mesa correcta', 'Las cantidades', 'Las notas de cada plato'],
        script: 'Antes de enviar, revisa tres cosas: la mesa, las cantidades y las notas de cada plato.',
        layout: 'text_only',
        theme: 'accent',
      },
      {
        name: 'Cierre',
        title: '¡Ya puedes atender tus mesas!',
        text: 'Repite esta ruta cuando quieras.',
        script: '¡Muy bien! Ya puedes atender tus mesas con Vendix. Repite esta ruta cuando quieras.',
      },
    ],
  ),
  starter(
    {
      id: 'caja',
      name: 'Caja',
      description: 'Abrir la caja, vender, cobrar y cerrar el turno.',
      icon: 'shopping-cart',
    },
    'El turno de caja de principio a fin.',
    [],
    ['cashier'],
    [
      {
        name: 'Bienvenida',
        eyebrow: 'Ruta para caja',
        title: 'Tu turno de caja, de principio a fin',
        text: 'Abrir, vender, cobrar y cerrar sin enredos.',
        script: '¡Hola! En esta ruta vas a ver tu turno de caja completo: abrir, vender, cobrar y cerrar.',
      },
      {
        name: 'Abrir la caja',
        title: 'Empieza por abrir la caja',
        text: 'Cuenta la base y escríbela al abrir el turno.',
        script: 'Antes de la primera venta, cuenta el dinero de la base y escríbelo al abrir el turno.',
        layout: 'image_left',
        theme: 'surface',
      },
      {
        name: 'Vender y cobrar',
        eyebrow: 'Paso a paso',
        title: 'Vende y cobra',
        list: ['Agrega los productos', 'Escoge el cliente si pide factura', 'Elige cómo paga', 'Entrega el recibo'],
        ordered: true,
        script:
          'Agrega los productos. Si la persona pide factura, escoge el cliente. Elige cómo paga y entrega el recibo.',
      },
      {
        name: 'Cerrar el turno',
        title: 'Cierra contando',
        text: 'Cuenta el efectivo y compáralo con lo que muestra Vendix.',
        script: 'Al terminar, cuenta el efectivo, escríbelo en el cierre y compáralo con lo que muestra Vendix.',
        theme: 'brand_dark',
      },
    ],
  ),
  starter(
    {
      id: 'paso-a-paso',
      name: 'Una tarea paso a paso',
      description: 'Para enseñar una sola cosa: qué es, cómo se hace y un repaso.',
      icon: 'list-checks',
    },
    '',
    [],
    [],
    [
      {
        name: 'Presentación',
        eyebrow: 'Aprende a',
        title: 'Escribe aquí la tarea',
        text: 'Cuenta para qué sirve en una frase.',
        script: '',
      },
      {
        name: 'Paso a paso',
        title: 'Cómo se hace',
        list: ['Primer paso', 'Segundo paso', 'Tercer paso'],
        ordered: true,
        script: '',
        layout: 'image_left',
        theme: 'surface',
      },
      { name: 'Repaso', title: 'Recuerda', list: ['Una idea', 'Otra idea'], script: '', layout: 'text_only', theme: 'accent' },
    ],
  ),
];

export const findStarter = (id: string | null): RouteStarter | null =>
  ROUTE_STARTERS.find((item) => item.id === id) ?? null;
