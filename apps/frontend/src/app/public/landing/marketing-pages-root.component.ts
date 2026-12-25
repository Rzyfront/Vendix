import { ChangeDetectionStrategy, Component } from '@angular/core';
import { RouterOutlet } from '@angular/router';

/**
 * SEO-TECH-02: raíz del prerender de las páginas comerciales distintas de la portada
 * (/pricing, /soluciones/software-pos, /sectores/restaurantes, /implementacion y
 * /migracion). Solo la usa `main.marketing-preview.server.ts`. En el navegador esas
 * páginas arrancan con la entrada normal y `main.ts` salta la hidratación de la raíz.
 */
@Component({
  selector: 'app-root',
  standalone: true,
  imports: [RouterOutlet],
  template: '<router-outlet />',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MarketingPagesRootComponent {}
