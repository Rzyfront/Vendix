import { Injectable, InjectionToken, PLATFORM_ID, computed, inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import {
  WORKFLOW_NODE_LIBRARY_EXTENSIONS,
  flattenNodeLibraryExtensions,
} from './node-library.registry';
import {
  LibraryPrefs,
  LibraryStorage,
  buildNodeLibrary,
  findLibraryItem,
  libraryStorageKey,
  readLibraryPrefs,
  recordRecent,
  toggleFavorite,
  writeLibraryPrefs,
} from './node-library.utils';

/** Where recents and favorites live; `null` when there is no browser storage. */
export const NODE_LIBRARY_STORAGE = new InjectionToken<LibraryStorage | null>('NODE_LIBRARY_STORAGE', {
  providedIn: 'root',
  factory: () => {
    if (!isPlatformBrowser(inject(PLATFORM_ID))) return null;
    try {
      return typeof localStorage === 'undefined' ? null : localStorage;
    } catch {
      return null;
    }
  },
});

/**
 * QUI-1225 · State of the node library: the catalog (built-in plus registered
 * extensions) and the viewer's recents and favorites, kept per user and store
 * in browser storage.
 *
 * Provided by the editor page (`WorkflowEditorPageComponent.providers`), not
 * in root: a component-level provider resolves `WORKFLOW_NODE_LIBRARY_EXTENSIONS`
 * through the injector of the route that renders the editor, so extensions
 * registered in a lazy route's `providers` show up too.
 */
@Injectable()
export class WorkflowNodeLibraryService {
  private readonly auth = inject(AuthFacade);
  private readonly storage = inject(NODE_LIBRARY_STORAGE);
  readonly extensions = inject(WORKFLOW_NODE_LIBRARY_EXTENSIONS, { optional: true }) ?? [];
  private readonly flat = flattenNodeLibraryExtensions(this.extensions);

  readonly library = buildNodeLibrary(this.flat);

  private readonly local = signal<{ key: string; prefs: LibraryPrefs } | null>(null);

  /** `vendix.workflows.library.<storeId>.<userId>` */
  readonly storageKey = computed(() => {
    const user = this.auth.user() as { store?: { id?: number }; store_id?: number } | null;
    return libraryStorageKey(user?.store?.id ?? user?.store_id, this.auth.userId());
  });

  readonly prefs = computed<LibraryPrefs>(() => {
    const key = this.storageKey();
    const local = this.local();
    return local && local.key === key ? local.prefs : readLibraryPrefs(this.storage, key);
  });

  find(id: string | null | undefined) {
    return findLibraryItem(this.library, id);
  }

  /** The registered node behind an `extension` item. */
  extensionNode(ref: string) {
    return this.flat.nodes.find((n) => n.id === ref) ?? null;
  }

  /** Puts the item first in «Recientes» (the last 6 inserted). */
  recordInsert(id: string): void {
    this.update((p) => recordRecent(p, id));
  }

  toggleFavorite(id: string): void {
    this.update((p) => toggleFavorite(p, id));
  }

  private update(change: (prefs: LibraryPrefs) => LibraryPrefs): void {
    const key = this.storageKey();
    const next = change(this.prefs());
    this.local.set({ key, prefs: next });
    writeLibraryPrefs(this.storage, key, next);
  }
}
