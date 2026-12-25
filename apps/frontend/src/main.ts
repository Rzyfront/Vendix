import { bootstrapApplication } from '@angular/platform-browser';
import { registerLocaleData } from '@angular/common';
import localeEsCO from '@angular/common/locales/es-CO';
import localeEsCOExtra from '@angular/common/locales/extra/es-CO';
import { appConfig } from './app/app.config';
import { AppComponent } from './app/app.component';
import {
  discardMarketingPrerender,
  shouldUseMarketingEntry,
} from './app/public/landing/marketing-entry.util';

// Register es-CO locale globally so DatePipe / CurrencyPipe with 'es-CO'
// (used across the admin panels — checkout, invoices, accounting reports)
// don't throw NG0701 "Missing locale data".
registerLocaleData(localeEsCO, 'es-CO', localeEsCOExtra);

const marketingEntry =
  typeof window !== 'undefined' &&
  typeof document !== 'undefined' &&
  shouldUseMarketingEntry(window.location, document);

// SEO-TECH-02: /pricing y las demás páginas comerciales llegan prerenderizadas con otra
// raíz; la entrada normal las vuelve a pintar, así que no intenta hidratar ese árbol.
if (typeof document !== 'undefined' && !marketingEntry) {
  document
    .querySelector('app-root[data-marketing-prerender]')
    ?.setAttribute('ngSkipHydration', '');
}

// El arranque normal monta un árbol distinto del HTML y silencia NG0505. El
// comercial hidrata, y ahí un error de hidratación tiene que verse en consola.
if (typeof window !== 'undefined' && !marketingEntry) {
  const originalConsoleError = console.error.bind(console);
  console.error = (...args: unknown[]) => {
    const first = args[0];
    if (typeof first === 'string' && first.includes('NG0505')) return;
    originalConsoleError(...args);
  };
}

if (marketingEntry) {
  // Import dinámico: el resto de rutas y hosts no descargan este arranque.
  Promise.all([
    import('./app/public/landing/marketing-root.component'),
    import('./app/public/landing/marketing-client.config'),
  ])
    .then(([{ MarketingRootComponent }, { marketingClientConfig }]) =>
      bootstrapApplication(MarketingRootComponent, marketingClientConfig),
    )
    .catch((err) => console.error(err));
} else {
  if (typeof document !== 'undefined') discardMarketingPrerender(document);
  bootstrapApplication(AppComponent, appConfig).catch((err) =>
    console.error(err),
  );
}
