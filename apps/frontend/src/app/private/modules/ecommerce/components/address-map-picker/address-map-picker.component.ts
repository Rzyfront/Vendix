import { NgTemplateOutlet } from '@angular/common';
import {
  AfterViewInit,
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  OnDestroy,
  ViewEncapsulation,
  effect,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { loadMaplibre } from '../../../../../shared/utils/maplibre-loader.util';

/** Simple lat/lng pair used for map center and marker position. */
interface LatLng {
  lat: number;
  lng: number;
}

/**
 * Default view when there is NO located point yet: the whole of Colombia. The
 * map is always visible (even without GPS), so with no coordinate we frame the
 * country and drop NO marker — a marker only appears once there is a real point
 * (GPS, a map click/drag, or a forward-geocoded typed address).
 */
const COLOMBIA_CENTER: LatLng = { lat: 4.0, lng: -73.0 };
const COUNTRY_ZOOM = 5;
/** Zoom used to frame a whole municipality (visual only, no marker). */
const CITY_ZOOM = 12;
/** Zoom used once an actual point exists, close enough to place the marker. */
const POINT_ZOOM = 16;
/** Primary basemap budget: if no `load` within this window, swap to the fallback. */
const PRIMARY_TIMEOUT_MS = 6000;
/** Fallback basemap budget: if it also fails to load, the map is un-renderable. */
const FALLBACK_TIMEOUT_MS = 8000;

/**
 * Basemap style. OpenFreeMap `bright` (OSM data, KEYLESS, backed by OSMF/Fastly):
 * a street-oriented style that labels calles and carreras prominently so the
 * customer can place the marker on the right corner.
 */
const BASEMAP_STYLE = 'https://tiles.openfreemap.org/styles/bright';

/**
 * Fallback basemap: inline MapLibre v8 style with a single raster source (the
 * official OpenStreetMap tile server — keyless; CARTO now watermarks keyless
 * requests with "API KEY REQUIRED"). No style JSON, glyphs or sprites to fetch,
 * so it survives the failure of OpenFreeMap's style/vector endpoints. Used at
 * most once per map and only as an emergency fallback (OSMF tile usage policy).
 */
const FALLBACK_STYLE = {
  version: 8,
  sources: {
    'osm-raster': {
      type: 'raster',
      tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
      tileSize: 256,
      maxzoom: 19,
      attribution: '© OpenStreetMap contributors',
    },
  },
  layers: [
    { id: 'osm-raster', type: 'raster', source: 'osm-raster' },
  ],
};

const RADIUS_LAYER = 'amp-radius';
const METERS_PER_DEGREE = 111_320;

/** Closed ring of `[lng, lat]` around a point; exact enough for a range of kilometres. */
export function circleRing(center: LatLng, radiusM: number, steps = 64): [number, number][] {
  const dLat = radiusM / METERS_PER_DEGREE;
  const dLng = dLat / Math.max(0.01, Math.cos((center.lat * Math.PI) / 180));
  return Array.from({ length: steps + 1 }, (_, i): [number, number] => {
    const angle = (2 * Math.PI * (i % steps)) / steps;
    return [center.lng + dLng * Math.cos(angle), center.lat + dLat * Math.sin(angle)];
  });
}

/**
 * Custom "locate me" map control. Renders identically to MapLibre's native
 * `GeolocateControl` (reuses its `.maplibregl-ctrl-geolocate` /
 * `.maplibregl-ctrl-icon` classes from the already-loaded maplibre-gl.css) but
 * NEVER calls `navigator.geolocation` itself — it only reports the click via
 * `onClick`. This lets the parent decide whether to show a priming
 * permission modal BEFORE the browser's own permission prompt, which the
 * native control has no hook for. GPS must never fire without this explicit
 * user gesture.
 */
class LocateButtonControl {
  private container: HTMLDivElement | null = null;

  constructor(private readonly onClick: () => void) {}

  onAdd(): HTMLElement {
    this.container = document.createElement('div');
    this.container.className = 'maplibregl-ctrl maplibregl-ctrl-group';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'maplibregl-ctrl-geolocate';
    button.setAttribute('aria-label', 'Usar mi ubicación actual');
    button.setAttribute('title', 'Usar mi ubicación actual');
    const icon = document.createElement('span');
    icon.className = 'maplibregl-ctrl-icon';
    icon.setAttribute('aria-hidden', 'true');
    button.appendChild(icon);
    button.addEventListener('click', () => this.onClick());
    this.container.appendChild(button);
    return this.container;
  }

  onRemove(): void {
    this.container?.parentNode?.removeChild(this.container);
    this.container = null;
  }
}

/**
 * MapLibre-based location picker shown ABOVE the shipping-address form. The map
 * is ALWAYS visible (it does not wait for GPS permission): with no located point
 * it frames Colombia, and it centers on a real coordinate whenever one arrives —
 * from GPS, a click/drag, or a forward-geocoded address the customer typed.
 *
 * A draggable marker appears only once a point exists; dragging or clicking the
 * map emits the new coordinate so the parent can reverse-geocode + re-fill.
 *
 * While the tiles load, a skeleton reserves the space; if the map cannot render
 * at all (WebGL unsupported, tiles unreachable, dynamic import fails), a
 * placeholder replaces it so the customer is never stuck on a broken canvas.
 *
 * `maplibre-gl` is loaded via dynamic import so it stays OUT of the main bundle
 * and only downloads when this component is instantiated. Exact coordinates are
 * NEVER rendered as text — the map is the only representation the customer sees.
 *
 * Uses `ViewEncapsulation.None` so the imported MapLibre stylesheet (global
 * `.maplibregl-*` classes) applies to the runtime-created canvas and controls.
 */
@Component({
  selector: 'app-address-map-picker',
  standalone: true,
  imports: [NgTemplateOutlet],
  templateUrl: './address-map-picker.component.html',
  styleUrls: ['./address-map-picker.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
  encapsulation: ViewEncapsulation.None,
})
export class AddressMapPickerComponent implements AfterViewInit, OnDestroy {
  /** Coordinate to center the map / marker on. Null → frame Colombia, no marker. */
  readonly center = input<LatLng | null>(null);
  /**
   * Visual-only framing (e.g. the centroid of the single covered municipality).
   * Frames the map at `CITY_ZOOM` WITHOUT a marker and never emits `located`.
   * Ignored whenever `center` is set.
   */
  readonly focusArea = input<LatLng | null>(null);
  /**
   * When `true`, the "locate me" control does NOT call
   * `navigator.geolocation` itself — it only emits `locateRequested` so the
   * parent can gate GPS behind its own priming/permission flow (checkout's
   * pattern: geolocate directly if `granted`, show a modal if `prompt`, toast
   * if `denied`/`unsupported`).
   *
   * When `false` (default), AMP uses MapLibre's native `GeolocateControl`
   * exactly like before `locateRequested` existed: a click resolves GPS
   * itself and emits `located` with the resulting coordinate. This keeps
   * consumers that only listen to `(located)` (e.g. `app-address-form-fields`,
   * the shipping-method origin picker) working without wiring
   * `locateRequested` themselves.
   */
  readonly delegateLocate = input(false);
  /**
   * Where the drag/type hint (`.amp-hint`) renders relative to the map.
   * Default `'bottom'` keeps every existing consumer (POS
   * `app-address-form-fields`, the customer-modal, the dispatch-note editor)
   * unchanged: hint below the map. Checkout passes `'top'` (owner directive,
   * 2026-09-27) so the hint sits in the same "map column" rhythm as the
   * warning/loading-chip/precision-badge indicators that live ABOVE the map
   * in the parent template — aviso → hint → mapa, one flex column, one gap.
   * `'none'`: the shipping origin (QUI-1373), where the pin IS the saved value.
   */
  readonly hintPosition = input<'top' | 'bottom' | 'none'>('bottom');
  /** Metres of a range drawn around the point, always in full view. Null → no circle. */
  readonly radiusM = input<number | null>(null);
  /** Replaces the delivery texts where the point is not a delivery (empty = those texts). */
  readonly hint = input('');
  readonly failedText = input('No pudimos mostrar el mapa. Usa tu ubicación para ubicar la entrega.');
  /** Emitted with the new coordinate whenever the marker is moved. */
  readonly located = output<LatLng>();
  /**
   * Emitted once the map is ready to consume a coordinate (MapLibre `load`
   * event). Also emitted on the error path so the parent never blocks a
   * manual flow waiting for a map that will never load.
   */
  readonly mapReady = output<void>();
  /**
   * Emitted exactly once when the map could NOT be rendered at all (both the
   * primary and the fallback basemap failed, or MapLibre/WebGL init threw).
   * Additive to `mapReady` (which also still fires on that path). Lets the
   * parent offer its own alternatives; the placeholder already offers a
   * "Usar mi ubicación" action.
   */
  readonly mapFailed = output<void>();
  /**
   * Emitted when the user clicks the "locate me" control AND `delegateLocate`
   * is `true`. Reports the gesture only — the parent owns the actual
   * `navigator.geolocation` call (and any priming permission modal) so GPS
   * never fires without this explicit click. Ignored when `delegateLocate`
   * is `false` (native `GeolocateControl` handles GPS itself in that mode).
   */
  readonly locateRequested = output<void>();

  readonly mapContainer =
    viewChild.required<ElementRef<HTMLDivElement>>('mapContainer');

  /** True while the basemap tiles are still loading (drives the skeleton). */
  readonly loading = signal(true);
  /** True when the map could not be rendered at all (drives the placeholder). */
  readonly error = signal(false);
  /** True once an actual point/marker exists (drives the drag hint vs. prompt). */
  readonly hasPoint = signal(false);

  // MapLibre instances are typed as `unknown`/`any` because the library is
  // dynamically imported; they are never read from the template.
  private maplibregl: any = null;
  private map: any = null;
  private marker: any = null;
  private mapLoaded = false;
  /** True once a real basemap tile arrived for the current style. */
  private tileLoaded = false;
  /** Guards the `mapReady` output so it fires exactly once. */
  private mapReadyEmitted = false;
  /** Guards the `mapFailed` output so it fires exactly once. */
  private mapFailedEmitted = false;
  /** True once the one-shot swap to `FALLBACK_STYLE` happened. */
  private usingFallbackStyle = false;
  private loadTimer: ReturnType<typeof setTimeout> | null = null;
  /** Delays collapsing the map credit so it flashes briefly (~0.3s) on load. */
  private attribTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Owner directive (2026-09-27): a consumer (checkout) can now resize the
   * map container purely via CSS (`--amp-map-aspect-ratio: 1 / 1`, see
   * `.scss`) — a change MapLibre never sees on its own, since it only
   * measures the canvas on window `resize` or an explicit `.resize()` call.
   * Observing the container itself catches ANY size change (aspect-ratio,
   * grid reflow, sidebar collapse, etc.), not just a viewport resize.
   */
  private resizeObserver: ResizeObserver | null = null;

  constructor() {
    // Re-center the map + (lazily) create the marker when the parent pushes a
    // coordinate (GPS, forward-geocode, etc.). If its center is cleared, remove
    // the existing pin too so the control cannot return to stale coordinates.
    effect(() => {
      const next = this.center();
      if (next && this.mapLoaded && this.map) {
        this.ensureMarker(next);
        this.map.flyTo({ center: [next.lng, next.lat], zoom: POINT_ZOOM });
      } else if (!next && this.map && this.marker) {
        this.clearMarker();
      }
    });

    // After the re-centering above, so a range frames the map instead of the point zoom.
    effect(() => {
      this.center();
      this.radiusM();
      this.drawRadius();
    });

    // Visual framing only: never creates a marker nor emits a coordinate.
    effect(() => {
      const area = this.focusArea();
      const point = this.center();
      if (area && !point && this.mapLoaded && this.map) {
        this.map.flyTo({ center: [area.lng, area.lat], zoom: CITY_ZOOM });
      }
    });
  }

  async ngAfterViewInit(): Promise<void> {
    try {
      // Shared loader: lazy chunk + v6 worker URL (ESM-only, no default export).
      this.maplibregl = await loadMaplibre();
      // The center may change while the lazy MapLibre chunk downloads.
      const start = this.center();
      const area = start ? null : this.focusArea();

      this.map = new this.maplibregl.Map({
        container: this.mapContainer().nativeElement,
        style: BASEMAP_STYLE,
        center: start
          ? [start.lng, start.lat]
          : area
            ? [area.lng, area.lat]
            : [COLOMBIA_CENTER.lng, COLOMBIA_CENTER.lat],
        zoom: start ? POINT_ZOOM : area ? CITY_ZOOM : COUNTRY_ZOOM,
        locale: {
          'GeolocateControl.FindMyLocation': 'Usar mi ubicación actual',
          'GeolocateControl.LocationNotAvailable': 'Ubicación no disponible',
        },
        attributionControl: false,
      });

      this.map.addControl(
        new this.maplibregl.NavigationControl({ showCompass: false }),
        'top-right',
      );
      // Fullscreen: lets the customer expand the map to place the pin precisely.
      this.map.addControl(new this.maplibregl.FullscreenControl(), 'top-right');
      // "Ubicarme": behavior depends on `delegateLocate`.
      if (this.delegateLocate()) {
        // Delegated mode: reports the gesture via `locateRequested` only — it
        // never calls navigator.geolocation itself. The parent owns the
        // actual GPS request so it can show a priming permission modal first
        // when the browser permission is still undecided. GPS must NEVER
        // fire without this explicit click.
        this.map.addControl(this.createLocateButtonControl(), 'top-right');
      } else {
        // Default mode (pre-`locateRequested` behavior): MapLibre's native
        // GeolocateControl resolves GPS itself and drops/moves the marker,
        // emitting `located` with the resulting coordinate. Used by
        // consumers that only listen to `(located)` and never wired
        // `locateRequested` (e.g. `app-address-form-fields`, the shipping
        // origin picker).
        const geolocate = new this.maplibregl.GeolocateControl({
          // timeout + maximumAge keep the "locate me" button fast: reuse a
          // recent fix and never hang waiting for a perfect one.
          positionOptions: {
            enableHighAccuracy: true,
            timeout: 6000,
            maximumAge: 30000,
          },
          trackUserLocation: false,
          showUserLocation: false,
          showAccuracyCircle: false,
        });
        this.map.addControl(geolocate, 'top-right');
        geolocate.on('geolocate', (pos: any) => {
          const coord = { lat: pos.coords.latitude, lng: pos.coords.longitude };
          this.ensureMarker(coord);
          this.map.flyTo({ center: [coord.lng, coord.lat], zoom: POINT_ZOOM });
          this.emitFromMarker();
        });
      }
      this.map.addControl(
        new this.maplibregl.AttributionControl({ compact: true }),
        'bottom-right',
      );

      // Keep the canvas in sync with a container whose size CSS controls
      // (aspect-ratio, flex/grid reflow) rather than the viewport alone.
      // Guarded by `this.map?.` so a resize firing after `ngOnDestroy` (the
      // observer is disconnected there, but a queued callback can still run
      // once) never throws on a null map.
      if (typeof ResizeObserver !== 'undefined') {
        this.resizeObserver = new ResizeObserver(() => {
          this.map?.resize();
        });
        this.resizeObserver.observe(this.mapContainer().nativeElement);
      }

      // A marker exists from the start ONLY if we already have a point.
      if (start) this.ensureMarker(start);

      // Clicking the map is a convenience that positions/creates the marker.
      this.map.on('click', (event: any) => {
        this.ensureMarker({ lat: event.lngLat.lat, lng: event.lngLat.lng });
        this.emitFromMarker();
      });

      const onLoaded = () => this.handleMapLoaded();
      // A real tile (not just style JSON) is the only proof the basemap renders.
      this.map.on('data', (e: any) => {
        if (e?.dataType === 'source' && e?.tile) {
          this.tileLoaded = true;
          if (!this.mapLoaded && this.map?.isStyleLoaded?.()) onLoaded();
        }
      });
      // maplibre-gl 6.12 fires `load` once the (possibly swapped) style has
      // rendered, also after `setStyle` on a map that had not loaded yet.
      // `idle` is a belt-and-braces signal in case `load` is skipped; the
      // handler is idempotent. (`styledata` is NOT used: it fires as soon as
      // the style JSON parses, before any tile renders.)
      this.map.on('load', onLoaded);
      this.map.once('idle', onLoaded);

      // Primary basemap error/timeout → one-shot swap to the raster fallback.
      // Errors after `load` (single tile 404s) are ignored.
      this.map.on('error', (e: any) => {
        // A single failed tile (`e.tile`) is not a dead basemap: the timer covers it.
        if (!this.mapLoaded && !e?.tile) this.switchToFallbackStyle();
      });
      this.armLoadTimer(PRIMARY_TIMEOUT_MS);
    } catch {
      // WebGL unsupported / dynamic import failed / init threw → show the
      // actionable placeholder (locate button).
      this.failMap();
    }
  }

  /**
   * Marks the map as loaded. Ignored until a real tile arrived: `load`/`idle`
   * also fire when every tile request failed, which left a blank grey map.
   */
  private handleMapLoaded(): void {
    if (this.mapLoaded || !this.tileLoaded) return;
    this.mapLoaded = true;
    // A focus that arrived between map construction and `load` was
    // dropped by the effect (mapLoaded was false): frame it now.
    const pendingFocus = this.focusArea();
    if (!this.center() && pendingFocus) {
      this.map.jumpTo({
        center: [pendingFocus.lng, pendingFocus.lat],
        zoom: CITY_ZOOM,
      });
    }
    this.loading.set(false);
    // A slow basemap can finish AFTER the fallback timeout already raised the
    // "no se pudo cargar" placeholder. That placeholder is opaque and
    // absolute over the canvas, so without this the map renders fine
    // underneath but stays hidden for good. A real `load` wins.
    this.error.set(false);
    this.clearLoadTimer();
    this.emitMapReady();
    // Let the OSM/OpenFreeMap credit flash briefly (~0.3s) on load so it is
    // seen, then collapse it to the ⓘ button (maplibre-gl v5 renders it
    // expanded). Hover or click re-expands it (see the .scss :hover rule and
    // the native <summary> toggle).
    this.attribTimer = setTimeout(() => this.minimizeAttribution(), 300);
    // A point may have arrived during load → make sure it is shown.
    const c = this.center();
    if (c) {
      this.ensureMarker(c);
      this.map.flyTo({ center: [c.lng, c.lat], zoom: POINT_ZOOM });
    } else {
      this.clearMarker();
      const a = this.focusArea();
      if (a) this.map.flyTo({ center: [a.lng, a.lat], zoom: CITY_ZOOM });
    }
    // Ensure correct sizing after the container transitions into view.
    this.map.resize();
    this.drawRadius();
  }

  /** (Re)starts the load watchdog: first expiry swaps style, second fails the map. */
  private armLoadTimer(ms: number): void {
    this.clearLoadTimer();
    this.loadTimer = setTimeout(() => {
      this.loadTimer = null;
      if (this.mapLoaded) return;
      if (!this.usingFallbackStyle) this.switchToFallbackStyle();
      else this.failMap();
    }, ms);
  }

  /** One-shot swap to `FALLBACK_STYLE`; if it also fails to load, the map fails. */
  private switchToFallbackStyle(): void {
    if (this.usingFallbackStyle || this.mapLoaded || !this.map) return;
    this.usingFallbackStyle = true;
    // Primary-style tiles do not count for the fallback.
    this.tileLoaded = false;
    try {
      this.map.setStyle(FALLBACK_STYLE);
    } catch {
      this.failMap();
      return;
    }
    this.armLoadTimer(FALLBACK_TIMEOUT_MS);
  }

  /** Terminal failure: show the placeholder, emit `mapReady` + `mapFailed` once. */
  private failMap(): void {
    this.clearLoadTimer();
    this.loading.set(false);
    this.error.set(true);
    this.emitMapReady();
    if (!this.mapFailedEmitted) {
      this.mapFailedEmitted = true;
      this.mapFailed.emit();
    }
  }

  /**
   * Placeholder action when the map failed. Delegated mode only reports the
   * gesture; otherwise resolves GPS itself and emits `located` (errors ignored:
   * the parent keeps its manual/other flows).
   */
  onFallbackLocate(): void {
    if (this.delegateLocate()) {
      this.locateRequested.emit();
      return;
    }
    if (typeof navigator === 'undefined' || !navigator.geolocation) return;
    navigator.geolocation.getCurrentPosition(
      (pos) =>
        this.located.emit({
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
        }),
      () => {
        // Ignored on purpose: no map, no pin, nothing else to update.
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 },
    );
  }

  /**
   * maplibre-gl v5 renders a `compact: true` AttributionControl EXPANDED on
   * load (it adds `maplibregl-compact-show` + the `open` attribute). Strip both
   * once so only the ⓘ button shows; the OSM/OpenFreeMap credit stays fully
   * accessible on click, keeping the ODbL license satisfied without crowding
   * the form. The `maplibregl-compact` class remains, so MapLibre's internal
   * `_updateCompact()` never re-expands it on later resize/sourcedata events.
   */
  private minimizeAttribution(): void {
    const attrib = this.map
      ?.getContainer()
      ?.querySelector('.maplibregl-ctrl-attrib');
    attrib?.classList.remove('maplibregl-compact-show');
    attrib?.removeAttribute('open');
  }

  /** Delegated GPS control reports the click; the parent owns geolocation. */
  private createLocateButtonControl(): LocateButtonControl {
    return new LocateButtonControl(() => this.locateRequested.emit());
  }

  /** Lazily creates the draggable marker on first point, or moves the existing one. */
  private ensureMarker(coord: LatLng): void {
    if (!this.map || !this.maplibregl) return;
    if (!this.marker) {
      // anchor:'bottom' puts the pin TIP exactly on the coordinate (the default
      // 'center' anchor makes the pin hang below, reading as ~south of the point).
      this.marker = new this.maplibregl.Marker({
        draggable: true,
        color: '#16a34a',
        // With a range drawn, the tip must sit on its centre: MapLibre's default
        // offset already does that for a centred pin, and lifts a 'bottom' one ~18px.
        anchor: this.radiusM() == null ? 'bottom' : 'center',
      })
        .setLngLat([coord.lng, coord.lat])
        .addTo(this.map);
      this.marker.on('dragend', () => this.emitFromMarker());
      this.hasPoint.set(true);
    } else {
      this.marker.setLngLat([coord.lng, coord.lat]);
    }
  }

  /** Draws (or clears) the range and frames it whole. */
  private drawRadius(): void {
    if (!this.map || !this.mapLoaded) return;
    const center = this.center();
    const radius = this.radiusM();
    const ring = center && radius ? circleRing(center, radius) : null;
    const source = this.map.getSource?.(RADIUS_LAYER);
    if (!ring && !source) return;
    const data = {
      type: 'Feature',
      properties: {},
      geometry: { type: 'Polygon', coordinates: ring ? [ring] : [] },
    };
    if (source) {
      source.setData(data);
    } else {
      const color =
        getComputedStyle(this.mapContainer().nativeElement).getPropertyValue('--color-primary').trim() ||
        '#16a34a';
      this.map.addSource(RADIUS_LAYER, { type: 'geojson', data });
      this.map.addLayer({
        id: RADIUS_LAYER,
        type: 'fill',
        source: RADIUS_LAYER,
        paint: { 'fill-color': color, 'fill-opacity': 0.15 },
      });
      this.map.addLayer({
        id: `${RADIUS_LAYER}-line`,
        type: 'line',
        source: RADIUS_LAYER,
        paint: { 'line-color': color, 'line-width': 2 },
      });
    }
    if (!ring) return;
    const lngs = ring.map(([lng]) => lng);
    const lats = ring.map(([, lat]) => lat);
    this.map.fitBounds(
      [
        [Math.min(...lngs), Math.min(...lats)],
        [Math.max(...lngs), Math.max(...lats)],
      ],
      { padding: 24, maxZoom: 18, duration: 300 },
    );
  }

  /** Removes a stale address point without emitting a user location change. */
  private clearMarker(): void {
    try {
      this.marker?.remove?.();
    } catch {
      // Ignore a marker already detached by a lost WebGL context.
    }
    this.marker = null;
    this.hasPoint.set(false);
  }

  private emitFromMarker(): void {
    if (!this.marker) return;
    const lngLat = this.marker.getLngLat();
    this.located.emit({ lat: lngLat.lat, lng: lngLat.lng });
  }

  private clearLoadTimer(): void {
    if (this.loadTimer) {
      clearTimeout(this.loadTimer);
      this.loadTimer = null;
    }
  }

  /**
   * Emits `mapReady` exactly once (success or error path) so the parent can
   * gate geolocation prompts on a settled map without double-firing.
   */
  private emitMapReady(): void {
    if (this.mapReadyEmitted) return;
    this.mapReadyEmitted = true;
    this.mapReady.emit();
  }

  ngOnDestroy(): void {
    this.clearLoadTimer();
    if (this.attribTimer) clearTimeout(this.attribTimer);
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    try {
      this.marker?.remove?.();
      this.map?.remove?.();
    } catch {
      // MapLibre can throw if the WebGL context was already lost — ignore.
    }
    this.marker = null;
    this.map = null;
    this.maplibregl = null;
  }
}
