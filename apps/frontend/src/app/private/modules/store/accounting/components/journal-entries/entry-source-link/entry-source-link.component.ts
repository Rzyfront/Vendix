import { Component, computed, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import { EntrySource } from '../../../interfaces/accounting.interface';

/**
 * FT1 · RT1.2/RT1.4: origen del asiento con enlace al documento.
 * Muestra «Factura FE-1045», «Manual», «Sin documento origen» o
 * «Documento no disponible»; nunca un id interno (DT-68).
 */
@Component({
  selector: 'vendix-entry-source-link',
  standalone: true,
  imports: [RouterLink],
  template: `
    @if (source(); as src) {
      @if (link(); as route) {
        <a
          class="text-sm font-medium text-primary hover:underline"
          [routerLink]="route.path"
          [queryParams]="route.query_params ?? null"
          (click)="$event.stopPropagation()"
          >{{ src.display }}</a
        >
      } @else {
        <span class="text-sm" [class]="muted() ? 'text-text-secondary italic' : 'text-text-primary'">{{ src.display }}</span>
      }
      @if (showThirdParty() && src.third_party?.name) {
        <span class="block text-xs text-text-secondary">{{ src.third_party?.name }}</span>
      }
    } @else {
      <span class="text-sm text-text-secondary italic">Sin documento origen</span>
    }
  `,
})
export class EntrySourceLinkComponent {
  readonly source = input<EntrySource | null | undefined>(null);
  readonly showThirdParty = input(false);
  /** Desactiva el enlace (p. ej. dentro del propio documento). */
  readonly linkable = input(true);

  readonly link = computed(() => {
    const src = this.source();
    return this.linkable() && src?.status === 'linked' && src.route ? src.route : null;
  });

  readonly muted = computed(() => {
    const status = this.source()?.status;
    return status === 'without_source' || status === 'unavailable';
  });
}
