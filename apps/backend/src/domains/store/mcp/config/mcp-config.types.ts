import type { PanelRoute } from './mcp-panel.service';
import type { Lista } from './mcp-config.refs';
import { leerRuta } from './mcp-config.text';

/** Lo que no se puede hacer y la persona o la IA pueden corregir. */
export class Rechazo extends Error {}

/** Un dato que se puede leer y cambiar, como se llama en pantalla. */
export type Campo =
  | string
  | {
      label: string;
      /** El dato es un número interno: se muestra el nombre de esa lista. */
      lista?: Lista;
      /** Lo mismo, para los números que van dentro de cada renglón. */
      dentro?: Readonly<Record<string, Lista>>;
      /** Dónde viene en la lectura, si no es en la misma ruta. */
      de?: string;
      /** Cuando la lectura lo trae con otra forma: cómo queda como se envía. */
      leer?: (actual: unknown) => unknown;
      /** La ruta deja igual los renglones que no van: con qué dato se reconocen. */
      por?: string;
      /** Se guarda como fracción (0,025) y por aquí va en porcentaje (2,5). */
      porcentaje?: true;
      /** Es una decisión de este cambio, no un dato guardado: no tiene antes. */
      sin_antes?: true;
    };
export type Campos = Readonly<Record<string, Campo>>;

/** Otra lectura del panel. `undefined` si la persona no la puede ver. */
export type Mirar = (
  route: PanelRoute,
  query?: Record<string, unknown>,
  params?: Record<string, string | number>,
) => Promise<unknown>;

/** Un cambio: una ruta del panel y los únicos datos que recibe por aquí. */
export interface Operacion {
  ruta: PanelRoute;
  /** Con verbo y completo: «Crear una caja». Es lo que la persona aprueba. */
  label: string;
  datos?: Campos;
  /** Va siempre en el envío y no lo escribe la IA. */
  fijo?: Readonly<Record<string, unknown>>;
  /** La ruta reemplaza todo: lo que no se mencione se envía como estaba. */
  completo?: true;
  /** Grupos (`address`) que la ruta reemplaza enteros: van con lo que ya tenían. */
  grupos?: readonly string[];
  /** La ruta recalcula unos con otros: si se cambia uno, los demás van como estaban. */
  juntos?: readonly string[];
  /** Con lo fiscal manejado por la empresa, la ruta no se lo deja a la tienda. */
  fiscal_propio?: true;
  /** Sección de `store_settings` que se envía entera (`pos`). */
  seccion?: string;
  /** Datos que aquí no pueden faltar, aunque la ruta los deje pasar. */
  exige?: readonly string[];
  /** La ruta no lleva `id`, pero el cambio es sobre un registro. */
  con_id?: true;
  /** Arma el envío cuando no tiene la forma de los datos. */
  cuerpo?: (
    datos: Record<string, unknown>,
    id: string | number | undefined,
    actual: unknown,
  ) => Record<string, unknown>;
  /** Completa el envío con datos de otra pantalla. Se repite al aprobar. */
  completa?: {
    rutas: readonly PanelRoute[];
    con: (mirar: Mirar, cuerpo: Record<string, unknown>) => Promise<Record<string, unknown>>;
  };
  /** Por qué Vendix no lo haría así. Se dice antes de pedir la aprobación. */
  no_si?: (datos: Record<string, unknown>, actual: unknown) => string | undefined;
  /**
   * Lo que depende de otra pantalla: lanza `Rechazo` si no se puede, o devuelve
   * lo que la persona debe saber. Se repite al aprobar.
   */
  revisa?: {
    rutas: readonly PanelRoute[];
    con: (
      mirar: Mirar,
      datos: Record<string, unknown>,
      actual: unknown,
      id: string | number | undefined,
    ) => Promise<string | undefined>;
  };
  /** Datos que van en la dirección y no en el envío. */
  en_ruta?: readonly string[];
  /** Datos que Vendix pone al aplicar y nadie ve. */
  secreto?: () => Record<string, unknown>;
  /** Lo que la persona debe saber antes de aprobar. */
  aviso?: string | ((actual: unknown) => string);
  /**
   * Cómo quedó, si la respuesta lo dice mejor que «listo». Lanza `Rechazo` si la
   * ruta respondió bien pero lo que se pidió no se logró.
   */
  resultado?: (respuesta: unknown) => string;
  /** La persona le escribe esta palabra a la IA, además de aprobar en Vendix. */
  palabra?: string;
}

/** Algo que se configura en una pantalla. */
export interface Ajuste {
  label: string;
  /** Lectura: una lista o un solo registro. Es la misma que lo verifica. */
  lee: PanelRoute;
  /** Cuando la lectura trae más de una cosa: dónde está esta. */
  en?: string;
  /** Cada renglón de la lectura trae varios de estos adentro. */
  dentro?: string;
  /** La lectura es una lista que se cambia entera: con qué nombre se envía. */
  envuelve?: string;
  consulta?: Readonly<Record<string, unknown>>;
  /** Un solo registro con todo su detalle. */
  uno?: PanelRoute;
  /** Con qué dato se identifica cada registro. Sin él, `id`. */
  clave?: string;
  /** Cómo se llama cada registro para la persona. Puede ser un dato de `ve`. */
  nombre?: readonly string[];
  /** El detalle no trae su nombre: sale de esta lista. */
  es?: Lista;
  /** Lo que se muestra además de lo que se puede cambiar. */
  ve?: Campos;
  cambios?: Readonly<Record<string, Operacion>>;
  /** Por qué este registro no se cambia, si es de los que no. */
  fijo_si?: (actual: unknown) => string | undefined;
  /** Solo lo aprueba el dueño de la tienda. */
  dueno?: true;
  /** Solo el dueño o un administrador: la regla está en el servicio y no en el permiso. */
  administra?: true;
  /** Su «antes» trae datos de personas: la IA lo ve solo si la conexión los permite. */
  personal?: true;
  /** Lo que la IA necesita saber para usarlo. */
  nota?: string;
}

export interface Seccion {
  /** El mismo de `settings-catalog.ts` en el panel. */
  id: string;
  label: string;
  /** Aviso de responsabilidad en cada cambio. */
  fiscal?: true;
  ajustes: Readonly<Record<string, Ajuste>>;
  /** Lo que no va por aquí, y por qué. La IA se lo dice a la persona. */
  en_el_panel: Readonly<Record<string, string>>;
}

export const lista = (label: string, de_lista: Lista, de?: string): Campo => ({
  label,
  lista: de_lista,
  ...(de ? { de } : {}),
});
export const leido = (label: string, de: string): Campo => ({ label, de });

/** Una tarifa que la ruta recibe como fracción. */
export const tarifa = (label: string): Campo => ({
  label: `${label} (%)`,
  porcentaje: true,
});

/** Renglones con solo estos datos: la lectura trae otros que el envío rechaza. */
export const filas =
  (path: string, ...datos: string[]) =>
  (actual: unknown): unknown => {
    const rows = path ? leerRuta(actual, path) : actual;
    return Array.isArray(rows)
      ? rows.map((row) =>
          Object.fromEntries(
            datos
              .map((dato) => [dato, leerRuta(row, dato)])
              .filter(([, value]) => value !== undefined),
          ),
        )
      : undefined;
  };

/** Una fecha sin hora: la lectura la trae con la medianoche pegada. */
export const dia = (label: string, path: string): Campo => ({
  label,
  leer: (actual) => {
    const value = leerRuta(actual, path);
    return typeof value === 'string' ? value.slice(0, 10) : value;
  },
});

export const renglones = (
  label: string,
  dentro: Readonly<Record<string, Lista>>,
  de?: string,
): Campo => ({ label, dentro, ...(de ? { de } : {}) });

/** Una operación, en una línea. */
export const op = (
  ruta: PanelRoute,
  label: string,
  datos?: Campos,
  extra: Partial<Operacion> = {},
): Operacion => ({ ruta, label, ...(datos ? { datos } : {}), ...extra });

const enFrase = (label: string): string =>
  /^\p{Lu}\p{Ll}/u.test(label) ? label[0].toLowerCase() + label.slice(1) : label;

/** Una sección de los ajustes de la tienda, con sus datos por ruta. */
export function ajustes(
  seccion: string,
  label: string,
  datos: Campos,
  extra: Partial<Ajuste> & Pick<Operacion, 'aviso' | 'revisa'> = {},
): Ajuste {
  const { aviso, revisa, ...resto } = extra;
  return {
    label,
    lee: 'GET store/settings',
    en: seccion,
    cambios: {
      editar: {
        ruta: 'PATCH store/settings',
        label: `Cambiar ${enFrase(label)}`,
        seccion,
        datos,
        ...(aviso ? { aviso } : {}),
        ...(revisa ? { revisa } : {}),
      },
    },
    ...resto,
  };
}
