import { ChangeDetectionStrategy, Component, DOCUMENT, inject } from '@angular/core';
import { VendixLandingComponent } from './vendix-landing/vendix-landing.component';

/**
 * SEO-TECH-11: raíz de la portada comercial de vendix.online/.
 *
 * La usan las dos puntas: el prerender (`main.marketing-preview.server.ts`) y el
 * arranque comercial del navegador (`marketing-client.config.ts`). Al ser el mismo
 * árbol, el navegador hidrata el HTML que ya llegó en vez de borrarlo y volver a
 * pintarlo, y el H1 deja de contar como un LCP tardío.
 */
@Component({
  selector: 'app-root',
  standalone: true,
  imports: [VendixLandingComponent],
  template: '<app-vendix-landing />',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MarketingRootComponent {
  constructor() {
    // La portada queda fuera del rediseño del panel (src/styles/ui-volume.scss).
    inject(DOCUMENT).documentElement.setAttribute('data-ui-marketing', '');
  }
}
