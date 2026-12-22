import { Injectable } from '@angular/core';

/**
 * Trabajo en curso que una recarga puede borrar.
 *  - `hasWork`: hay algo a medias (aunque se pueda conservar): nada se recarga solo.
 *  - `preserve`: lo guarda para después de la recarga. Devuelve null si quedó a salvo, o el nombre
 *    de lo que se perdería, para avisar antes.
 */
export interface UnsavedWorkSource {
  hasWork(): boolean;
  preserve(): string | null;
}

const FIELD_SELECTOR = 'input, textarea, select, [contenteditable]';
/** Buscadores y cantidades: no son datos sin guardar (la cantidad vive en el carrito). */
const IGNORED_SELECTOR =
  'input[type="search"], [role="search"], [role="searchbox"], app-inputsearch, app-list-search-bar, app-quantity-control, app-update-notice';
const GENERIC_LABEL = 'los datos que escribiste en esta pantalla';

interface TouchedField {
  initial: string;
  path: string;
  at: number;
}

/** QUI-1332 — «nunca se pierde una venta»: qué hay sin guardar antes de recargar la app. */
@Injectable({ providedIn: 'root' })
export class UnsavedWorkService {
  private readonly sources = new Set<UnsavedWorkSource>();
  private readonly focusValues = new WeakMap<Element, string>();
  private readonly touched = new Map<Element, TouchedField>();
  private inFlight = 0;
  private lastSavedAt = 0;

  register(source: UnsavedWorkSource): () => void {
    this.sources.add(source);
    return () => this.sources.delete(source);
  }

  /** Anota qué campos cambió la persona, sin depender de cómo esté hecho cada formulario. */
  startTracking(doc: Document): void {
    doc.addEventListener('focusin', (event) => this.rememberInitial(event), true);
    doc.addEventListener('beforeinput', (event) => this.rememberInitial(event), true);
    doc.addEventListener('input', (event) => this.markTouched(event), true);
  }

  mutationStarted(): void {
    this.inFlight++;
  }

  mutationFinished(saved: boolean): void {
    this.inFlight = Math.max(0, this.inFlight - 1);
    if (saved) this.lastSavedAt = Date.now();
  }

  hasMutationInFlight(): boolean {
    return this.inFlight > 0;
  }

  /** Espera a que termine lo que se está guardando. false = sigue pendiente. */
  async waitForMutations(maxMs: number): Promise<boolean> {
    const limit = Date.now() + maxMs;
    while (this.hasMutationInFlight()) {
      if (Date.now() >= limit) return false;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return true;
  }

  hasWork(): boolean {
    return (
      this.hasMutationInFlight() ||
      [...this.sources].some((source) => source.hasWork()) ||
      this.hasEditedFields() ||
      this.pageWarnsOnUnload()
    );
  }

  /** Guarda lo que se puede y devuelve lo que se perdería al recargar. */
  preserve(): string[] {
    const lost = new Set<string>();
    for (const source of this.sources) {
      const label = source.preserve();
      if (label) lost.add(label);
    }
    if (this.hasEditedFields() || this.pageWarnsOnUnload()) lost.add(GENERIC_LABEL);
    return [...lost];
  }

  private rememberInitial(event: Event): void {
    const field = this.fieldOf(event);
    if (field && !this.focusValues.has(field)) this.focusValues.set(field, this.valueOf(field));
  }

  private markTouched(event: Event): void {
    const field = this.fieldOf(event);
    if (!field) return;
    this.touched.set(field, {
      initial: this.focusValues.get(field) ?? '',
      path: field.ownerDocument.location.pathname,
      at: Date.now(),
    });
  }

  private fieldOf(event: Event): Element | null {
    const target = event.target;
    if (!(target instanceof Element)) return null;
    const field = target.closest(FIELD_SELECTOR);
    if (!field || field.closest(IGNORED_SELECTOR)) return null;
    // Marcar una casilla suele guardar al instante; si es de un formulario, Angular la marca ng-dirty.
    const type = field.getAttribute('type');
    if (type === 'checkbox' || type === 'radio') return null;
    const hint = `${field.getAttribute('placeholder') ?? ''} ${field.getAttribute('aria-label') ?? ''}`;
    return /buscar/i.test(hint) ? null : field;
  }

  private valueOf(field: Element): string {
    return 'value' in field ? String((field as HTMLInputElement).value) : (field.textContent ?? '');
  }

  private hasEditedFields(): boolean {
    for (const [field, info] of this.touched) {
      if (info.path !== field.ownerDocument.location.pathname) {
        this.touched.delete(field);
        continue;
      }
      if (!field.isConnected) {
        // Pudo ser un paso de un asistente (sigue en memoria) o un modal que ya se guardó.
        if (info.at <= this.lastSavedAt) this.touched.delete(field);
        else if (this.valueOf(field).trim() !== '') return true;
        continue;
      }
      if (this.valueOf(field) !== info.initial && !this.isPristineControl(field)) return true;
    }
    return Array.from(document.querySelectorAll('.ng-dirty:not(form)')).some(
      (el) => !el.closest(IGNORED_SELECTOR) && !el.querySelector(IGNORED_SELECTOR),
    );
  }

  /** El formulario marcó el campo como guardado (`markAsPristine`/`reset`) después de editarlo. */
  private isPristineControl(field: Element): boolean {
    if (field.classList.contains('ng-pristine')) return true;
    if (field.classList.contains('ng-dirty')) return false;
    let host = field.parentElement;
    while (host && !host.tagName.includes('-')) host = host.parentElement;
    return host?.classList.contains('ng-pristine') ?? false;
  }

  /** Pantallas que ya avisan al cerrar la pestaña (editores, constructores): se les pregunta igual. */
  private pageWarnsOnUnload(): boolean {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  }
}
