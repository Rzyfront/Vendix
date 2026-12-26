export interface GpsHelp {
  /** Teléfono o computador: cambia cómo se nombra el equipo. */
  readonly phone: boolean;
  /** Encender la ubicación del equipo. */
  readonly device: readonly string[];
  /** Dar permiso en el navegador. */
  readonly browser: readonly string[];
}

type Agent = Pick<Navigator, 'userAgent' | 'maxTouchPoints'>;

const ALLOW = 'Elige Permitir y vuelve a Vendix.';

/** QUI-1375 · Pasos para activar la ubicación, según el equipo y el navegador. */
export function gpsHelp({ userAgent: ua, maxTouchPoints }: Agent, installed = false): GpsHelp {
  const has = (pattern: RegExp): boolean => pattern.test(ua);
  // Un iPad se presenta como Mac; se distingue porque tiene pantalla táctil.
  const ios = has(/iPhone|iPad|iPod/) || (has(/Macintosh/) && maxTouchPoints > 1);
  if (ios) return iosHelp(has, installed);
  if (has(/Android/)) return androidHelp(has, installed);
  return computerHelp(has, installed);
}

type Has = (pattern: RegExp) => boolean;

function iosHelp(has: Has, installed: boolean): GpsHelp {
  const device = [
    'Abre Ajustes › Privacidad y seguridad › Localización.',
    'Enciende Localización.',
  ];
  const app = has(/CriOS/) ? 'Chrome' : has(/EdgiOS/) ? 'Edge' : has(/FxiOS/) ? 'Firefox' : null;
  if (app) {
    return {
      phone: true,
      device,
      browser: [`Abre Ajustes › Apps › ${app} › Ubicación.`, 'Elige «Al usar la app» y vuelve a Vendix.'],
    };
  }
  return {
    phone: true,
    device: [...device, 'En esa lista, abre «Sitios web de Safari» y elige «Al usar la app».'],
    browser: installed
      ? ['Cierra Vendix y ábrelo de nuevo.', 'Cuando pregunte por tu ubicación, toca Permitir.']
      : ['Toca el botón de la página, junto a la dirección web.', 'Abre Configuración del sitio web › Ubicación.', ALLOW],
  };
}

function androidHelp(has: Has, installed: boolean): GpsHelp {
  const device = ['Desliza hacia abajo desde el borde superior.', 'Toca Ubicación para encenderla.'];
  if (installed) {
    return {
      phone: true,
      device,
      browser: ['Mantén presionado el ícono de Vendix y toca Información.', 'Abre Permisos › Ubicación.', ALLOW],
    };
  }
  if (has(/SamsungBrowser/)) {
    return {
      phone: true,
      device,
      browser: ['Toca el candado junto a la dirección web.', 'Abre Permisos › Ubicación.', ALLOW],
    };
  }
  return {
    phone: true,
    device,
    browser: ['Toca el ícono a la izquierda de la dirección web.', 'Abre Permisos › Ubicación.', ALLOW],
  };
}

function computerHelp(has: Has, installed: boolean): GpsHelp {
  const mac = has(/Macintosh/);
  const firefox = has(/Firefox/);
  const safari = mac && !firefox && !has(/Chrome|Chromium|Edg/);
  const device = mac
    ? ['Abre Ajustes del Sistema › Privacidad y seguridad › Localización.', 'Enciende Localización y tu navegador en la lista.']
    : has(/Windows/)
      ? ['Abre Configuración › Privacidad y seguridad › Ubicación.', 'Enciende los servicios de ubicación y el acceso de las aplicaciones.']
      : ['Enciende la ubicación en la configuración del equipo.'];
  const browser = safari
    ? ['En el menú Safari, abre Configuración › Sitios web › Ubicación.', ALLOW]
    : installed
      ? ['Haz clic en el menú ⋮ de la ventana y abre la información de la app.', 'Busca Ubicación.', ALLOW]
      : ['Haz clic en el ícono a la izquierda de la dirección web.', firefox ? 'Quita el bloqueo de Ubicación.' : 'Busca Ubicación.', ALLOW];
  return { phone: false, device, browser };
}
