import { DestroyRef, inject } from '@angular/core';
import { Meta } from '@angular/platform-browser';

/**
 * La dirección lleva el enlace de la tarjeta: no se manda a otros sitios ni sale en
 * buscadores. Al salir de la página todo vuelve a como estaba.
 */
export function keepLinkPrivate(): void {
  const meta = inject(Meta);
  const tags = [
    { name: 'referrer', content: 'no-referrer' },
    { name: 'robots', content: 'noindex, nofollow' },
  ].map((tag) => ({ ...tag, previous: meta.getTag(`name="${tag.name}"`)?.getAttribute('content') ?? null }));
  for (const { name, content } of tags) meta.updateTag({ name, content });
  inject(DestroyRef).onDestroy(() => {
    for (const { name, previous } of tags) {
      if (previous === null) meta.removeTag(`name="${name}"`);
      else meta.updateTag({ name, content: previous });
    }
  });
}

/** iPadOS se presenta como un Mac, pero con pantalla táctil. */
export function isAppleMobile(device?: Pick<Navigator, 'userAgent' | 'maxTouchPoints'>): boolean {
  if (!device) return false;
  return /iPhone|iPad|iPod/.test(device.userAgent) || (/Macintosh/.test(device.userAgent) && device.maxTouchPoints > 1);
}
