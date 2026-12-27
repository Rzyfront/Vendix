import { Pipe, PipeTransform } from '@angular/core';

/** Logos propios de Vendix con copia WebP. El PNG sigue publicado como respaldo. */
const WEBP_COPIES: Readonly<Record<string, string>> = {
  'vlogo-128.png': 'vlogo-128.webp',
  'vlogomono.png': 'vlogomono.webp',
};

/**
 * `<picture class="contents"><source type="image/webp" [attr.srcset]="logo() | vendixWebp" /><img [src]="logo()" /></picture>`
 *
 * Copia liviana si el logo es el de Vendix. Con el logo de una tienda devuelve
 * `null`: sin `srcset`, el navegador ignora la fuente y usa el `<img>`.
 */
@Pipe({ name: 'vendixWebp', standalone: true })
export class VendixWebpPipe implements PipeTransform {
  transform(url: string | null | undefined): string | null {
    if (!url) return null;
    const slash = url.startsWith('/') ? '/' : '';
    const copy = WEBP_COPIES[url.slice(slash.length)];
    return copy ? slash + copy : null;
  }
}
