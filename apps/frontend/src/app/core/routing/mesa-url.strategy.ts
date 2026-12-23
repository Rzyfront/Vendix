import { Location } from '@angular/common';
import { Injectable, inject } from '@angular/core';
import {
  DefaultUrlSerializer,
  Params,
  UrlHandlingStrategy,
  UrlTree,
} from '@angular/router';

/** Token de la mesa: es lo que trae el QR impreso (`?mesa=<public_token>`). */
const MESA_PARAM = 'mesa';
/**
 * Visita ya registrada. Lo agrega la tienda después del primer ingreso, así que
 * una dirección con este dato es una recarga, un «atrás» o un enlace copiado, y
 * solo una sin él es un escaneo nuevo.
 */
const VISIT_PARAM = 'mesa_visita';

export interface MesaVisit {
  token: string;
  id: string;
}

/**
 * La dirección es la única fuente de verdad del modo mesa: `?mesa=` se conserva
 * mientras dura la visita y desaparece cuando termina.
 *
 * El router no ve estos parámetros (`extract`), de modo que `router.url`, los
 * `queryParams` de las páginas y la memoria de desplazamiento siguen igual que
 * en la tienda normal; `merge` los devuelve a la barra del navegador en cada
 * navegación. Sin `?mesa=` en la dirección se comporta como la de Angular.
 */
@Injectable({ providedIn: 'root' })
export class MesaUrlStrategy implements UrlHandlingStrategy {
  private readonly location = inject(Location);
  private readonly serializer = new DefaultUrlSerializer();

  /** `undefined` = nadie decidió aún: se respeta lo que traiga la dirección. */
  private visit: MesaVisit | null | undefined = undefined;

  /** Visita vigente, `null` si es tienda normal o `undefined` si falta decidir. */
  current(): MesaVisit | null | undefined {
    return this.visit;
  }

  /** Fija la visita (o la termina con `null`) y corrige la dirección actual. */
  set(visit: MesaVisit | null): void {
    this.visit = visit;
    const raw = this.serializer.parse(this.location.path(true));
    const url = this.serializer.serialize(this.merge(this.extract(raw), raw));
    if (!this.location.isCurrentPathEqualTo(url)) {
      this.location.replaceState(url, '', this.location.getState());
    }
  }

  /** Lo que dice la dirección actual del navegador. */
  read(): { token: string | null; visitId: string | null } {
    const params = this.serializer.parse(this.location.path()).queryParamMap;
    return {
      token: params.get(MESA_PARAM) || null,
      visitId: params.get(VISIT_PARAM) || null,
    };
  }

  /** Inicio de la tienda para recargas completas: conserva la mesa vigente. */
  homeUrl(): string {
    const params = this.visitParams();
    return Object.keys(params).length
      ? `/?${new URLSearchParams(params).toString()}`
      : '/';
  }

  shouldProcessUrl(): boolean {
    return true;
  }

  extract(url: UrlTree): UrlTree {
    if (!(MESA_PARAM in url.queryParams) && !(VISIT_PARAM in url.queryParams)) {
      return url;
    }
    const { [MESA_PARAM]: _token, [VISIT_PARAM]: _visit, ...rest } = url.queryParams;
    return new UrlTree(url.root, rest, url.fragment);
  }

  merge(newUrlPart: UrlTree, rawUrl: UrlTree): UrlTree {
    const params: Params =
      this.visit === undefined ? this.pick(rawUrl.queryParams) : this.visitParams();
    if (!Object.keys(params).length) return newUrlPart;
    return new UrlTree(
      newUrlPart.root,
      { ...newUrlPart.queryParams, ...params },
      newUrlPart.fragment,
    );
  }

  private visitParams(): Record<string, string> {
    return this.visit
      ? { [MESA_PARAM]: this.visit.token, [VISIT_PARAM]: this.visit.id }
      : {};
  }

  private pick(params: Params): Params {
    const kept: Params = {};
    for (const key of [MESA_PARAM, VISIT_PARAM]) {
      if (key in params) kept[key] = params[key];
    }
    return kept;
  }
}
