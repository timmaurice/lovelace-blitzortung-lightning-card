import { LitElement, html } from 'lit';
import { property, state } from 'lit/decorators.js';
import type { Map as MapLibreMap, MapOptions, Marker, LngLatBounds, IControl, RequestParameters } from 'maplibre-gl';
import { scalePow } from 'd3-scale';
import maplibreCss from 'maplibre-gl/dist/maplibre-gl.css';
import mapStyles from '../styles/map-styles.scss';
import { BlitzortungCardConfig, HomeAssistant, MapTileSource, Strike } from '../types';
import { localize } from '../localize';
import { entityDisplayName, periodToMs } from '../utils';
import { installMapLibreWorker } from '../maplibre-worker';

type PersonLocation = { entityId: string; lat: number; lon: number; name: string; picture?: string };

/** What MapLibre accepts as its `style` option: a URL, or a whole style object. */
type MapStyle = NonNullable<MapOptions['style']>;
/**
 * Just enough of the MapLibre style spec to find the URLs that have to be made absolute.
 * Deliberately structural: the full `StyleSpecification` lives in a transitive package that
 * `maplibre-gl` does not re-export, and nothing here needs the other 200 fields.
 */
type StyleWithUrls = {
  glyphs?: unknown;
  sprite?: unknown;
  sources?: Record<string, Record<string, unknown>>;
};

const NEW_STRIKE_CLASS = 'new-strike';
const DEFAULT_STRIKE_ICON = 'mdi:flash';
const DEFAULT_MAP_ZOOM = 8;
// MapLibre's own default upper bound. Clamping to anything higher would be a lie: the library
// caps the camera at 22, so a configured 24 would silently render as 22.
const MAX_MAP_ZOOM = 22;

const OPENFREEMAP_DARK_STYLE = 'https://tiles.openfreemap.org/styles/dark';
const OPENFREEMAP_LIGHT_STYLE = 'https://tiles.openfreemap.org/styles/positron';

// ─── Home Assistant's own tile proxy (`map_tiles`, HA 2026.9+) ────────────────────────────
// Requesting the base map straight from OpenFreeMap means every dashboard render sends a
// bounding box around the user's home to a third party, with no way to turn it off (issue
// #98). `map_tiles` proxies OpenStreetMap through the user's own instance instead.
//
// Home Assistant ships the MapLibre styles for it, so there is no style to author here: the
// style at `/static/map/{light,dark}.json` supplies the vector source, glyphs, sprites,
// attribution and zoom range. That is the same base map, in the same two themes, that Home
// Assistant's own map view draws — but it is fetched and rewritten here rather than handed to
// MapLibre as a URL, see `_loadCoreTilesStyle`.
const CORE_TILES_COMPONENT = 'map_tiles';
const CORE_TILES_LIGHT_STYLE = '/static/map/light.json';
const CORE_TILES_DARK_STYLE = '/static/map/dark.json';
// Everything the style then pulls — TileJSON, vector tiles, glyphs, sprites — lives under this
// prefix, and every one of them is refused with 401 unless the request carries a token.
const CORE_TILES_API_PREFIX = '/api/map_tiles/';
// Tokens rotate every 30 minutes, with the previous one staying valid. Renewing well inside
// that window means a tile request is never made with an expired token.
const CORE_TILES_TOKEN_REFRESH_MS = 10 * 60 * 1000;
const CORE_TILES_TOKEN_RETRY_MS = 30 * 1000;

/**
 * Custom top-left control holding the recenter button and the interaction lock. Mirrors
 * MapLibre's own control chrome (`maplibregl-ctrl`/`maplibregl-ctrl-group`) so it visually
 * matches the built-in zoom control it's stacked beneath, and keeps both buttons in one
 * group rather than stacking two shells and margins on a short map.
 */
class MapToolsControl implements IControl {
  private _container: HTMLElement | undefined;
  private _recenterLink: HTMLAnchorElement | undefined;
  private _lockLink: HTMLAnchorElement | undefined;

  constructor(
    private readonly onRecenter: () => void,
    private readonly onToggleLock: () => void,
    private readonly recenterLabel: string,
  ) {}

  onAdd(): HTMLElement {
    const container = document.createElement('div');
    container.className = 'maplibregl-ctrl maplibregl-ctrl-group';

    this._recenterLink = this._addButton(container, 'recenter-button', 'mdi:crosshairs-gps', this.onRecenter);
    this._recenterLink.setAttribute('aria-label', this.recenterLabel);
    this._lockLink = this._addButton(container, 'lock-button', 'mdi:lock-open-variant', this.onToggleLock);

    this._container = container;
    return container;
  }

  private _addButton(container: HTMLElement, className: string, icon: string, onClick: () => void): HTMLAnchorElement {
    const link = document.createElement('a');
    link.className = className;
    link.href = '#';
    link.innerHTML = `<ha-icon icon="${icon}"></ha-icon>`;
    link.setAttribute('role', 'button');
    link.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      onClick();
    });
    container.appendChild(link);
    return link;
  }

  onRemove(): void {
    this._container?.remove();
  }

  getRecenterLink(): HTMLAnchorElement | undefined {
    return this._recenterLink;
  }

  // The label names the action the click performs, not the state it is in.
  setLocked(isLocked: boolean, label: string): void {
    if (!this._lockLink) return;
    this._lockLink.classList.toggle('active', isLocked);
    this._lockLink.setAttribute('aria-label', label);
    this._lockLink.setAttribute('aria-pressed', String(isLocked));
    this._lockLink.title = label;
    this._lockLink.querySelector('ha-icon')?.setAttribute('icon', isLocked ? 'mdi:lock' : 'mdi:lock-open-variant');
  }
}

export class BlitzortungMap extends LitElement {
  @property({ attribute: false }) public hass!: HomeAssistant;
  @property({ attribute: false }) public config!: BlitzortungCardConfig;
  @property({ attribute: false }) public strikes: Strike[] = [];
  @property({ attribute: false }) public homeCoords: { lat: number; lon: number } | null = null;

  @state() private _userInteractedWithMap = false;
  @state() private _isLocked = false;

  private _map: MapLibreMap | undefined = undefined;
  private _strikeMarkers: Map<string, Marker> = new Map();
  private _homeMarker: Marker | undefined;
  private _personMarkers: Map<string, Marker> = new Map();
  private _appliedPersonSignature: string | undefined;
  private _newestStrikeId: string | null = null;
  private _maplibregl: typeof import('maplibre-gl') | undefined;
  private _programmaticMapChange = false;
  private _programmaticChangeSettleTimer: number | undefined;
  private _hasAutoZoomedOnce = false;
  // The bounds and container size auto-zoom last fitted; cleared to force a refit.
  private _fittedView: string | undefined;
  private _recenterButton: HTMLAnchorElement | undefined;
  private _mapTools: MapToolsControl | undefined;
  private _resizeObserver: ResizeObserver | null = null;
  private _isInitializingMap = false;
  // Set when the map could not be built (no WebGL, typically), so an unrelated `hass` update
  // does not retry it; a config change or a reconnect does.
  private _mapInitFailed = false;
  private _coreTilesToken: string | null = null;
  private _coreTilesTokenTimer: number | undefined;
  private _coreTilesTokenRetryTimer: number | undefined;
  private _coreTilesWarned = false;
  // Which theme the live map was built for, so a theme switch can be told from a re-render.
  // `undefined` while there is no map.
  private _appliedDarkMode: boolean | undefined;

  /** `map_theme_mode` wins where it is set; `auto` follows Home Assistant's own theme. */
  private get _darkMode(): boolean {
    if (this.config?.map_theme_mode === 'dark') return true;
    if (this.config?.map_theme_mode === 'light') return false;
    return this.hass?.themes?.darkMode ?? false;
  }

  // Off means: never fit to the strikes, and the recenter control becomes a plain reset action.
  private get _autoZoomEnabled(): boolean {
    return this.config.map_auto_zoom !== false;
  }

  // The zoom the map opens at, and resets to when auto-zoom is off.
  private get _configuredZoom(): number {
    const zoom = Number(this.config.map_zoom);
    if (!isFinite(zoom)) {
      return DEFAULT_MAP_ZOOM;
    }
    return Math.min(Math.max(zoom, 0), MAX_MAP_ZOOM);
  }

  private get _personLocations(): PersonLocation[] {
    const entityIds = this.config?.map_person_entities;
    if (!Array.isArray(entityIds) || !this.hass) {
      return [];
    }
    const locations: PersonLocation[] = [];
    for (const entityId of entityIds) {
      const state = this.hass.states[entityId];
      const lat = state?.attributes.latitude;
      const lon = state?.attributes.longitude;
      if (typeof lat !== 'number' || typeof lon !== 'number') {
        continue;
      }
      locations.push({
        entityId,
        lat,
        lon,
        name: entityDisplayName(this.hass, entityId),
        picture: typeof state.attributes.entity_picture === 'string' ? state.attributes.entity_picture : undefined,
      });
    }
    return locations;
  }

  private static _personSignature(locations: PersonLocation[]): string {
    return locations.map((p) => `${p.entityId}:${p.lat}:${p.lon}:${p.name}:${p.picture ?? ''}`).join('|');
  }

  private _showTooltip(event: MouseEvent, strike: Strike): void {
    this.dispatchEvent(new CustomEvent('show-tooltip', { detail: { event, strike }, bubbles: true, composed: true }));
  }

  private _moveTooltip(event: MouseEvent): void {
    this.dispatchEvent(new CustomEvent('move-tooltip', { detail: { event }, bubbles: true, composed: true }));
  }

  private _hideTooltip(): void {
    this.dispatchEvent(new CustomEvent('hide-tooltip', { bubbles: true, composed: true }));
  }

  connectedCallback(): void {
    super.connectedCallback();
    this._mapInitFailed = false;
    this._initMap();
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this._destroyMap();
  }

  protected updated(changedProperties: Map<string | number | symbol, unknown>): void {
    super.updated(changedProperties);
    if (!this._map) {
      if (changedProperties.has('config')) {
        this._mapInitFailed = false;
      }
      if (!this._mapInitFailed) {
        this._initMap();
      }
      return;
    }

    // A new `hass` is how an HA theme switch reaches the card in `auto` mode, and it arrives
    // as no config change at all. The style is chosen when the map is constructed, so a theme
    // the live map was not built for means building it again.
    if (this._appliedDarkMode !== undefined && this._darkMode !== this._appliedDarkMode) {
      this._destroyMap();
      this._initMap();
      return;
    }

    if (changedProperties.has('strikes') || changedProperties.has('homeCoords')) {
      this._updateMapMarkers();
    }

    // `hass` changes on every unrelated state update, so compare the positions themselves.
    if (BlitzortungMap._personSignature(this._personLocations) !== this._appliedPersonSignature) {
      this._updatePersonMarkers();
    }
    if (changedProperties.has('config')) {
      const oldConfig = changedProperties.get('config') as BlitzortungCardConfig;
      if (oldConfig) {
        // A saved config wins over the per-view toggle, or editing the card would leave the
        // map contradicting the setting just saved.
        if ((oldConfig.map_lock ?? false) !== (this.config.map_lock ?? false)) {
          this._isLocked = this.config.map_lock ?? false;
          this._applyLockedState();
        }
        if (
          (oldConfig.map_theme_mode ?? 'auto') !== (this.config.map_theme_mode ?? 'auto') ||
          (oldConfig.map_tile_source ?? 'auto') !== (this.config.map_tile_source ?? 'auto')
        ) {
          this._destroyMap();
          this._initMap();
        } else if (
          oldConfig.map_marker_style !== this.config.map_marker_style ||
          oldConfig.map_marker_icon !== this.config.map_marker_icon
        ) {
          this._strikeMarkers.forEach((marker) => {
            marker.remove();
          });
          this._strikeMarkers.clear();
          this._newestStrikeId = null;
          this._updateMapMarkers();
        } else if (
          oldConfig.map_auto_zoom !== this.config.map_auto_zoom ||
          oldConfig.map_zoom !== this.config.map_zoom
        ) {
          // Clearing `_hasAutoZoomedOnce` lets _autoZoomMap place the view again, so the
          // editor's live preview reflects the change without waiting for a new strike.
          this._userInteractedWithMap = false;
          this._hasAutoZoomedOnce = false;
          this._fittedView = undefined;
          this._updateMapMarkers();
          this._updateRecenterButtonState();
        }
      }
    }
    if (changedProperties.has('_userInteractedWithMap')) {
      this._updateRecenterButtonState();
    }
  }

  private _autoZoomMap(bounds: LngLatBounds): void {
    if (!this._map || this._userInteractedWithMap) {
      return;
    }

    let zoomFunc: (() => void) | null = null;

    // Never fit to the strikes, but do settle on home once - homeCoords can resolve after the
    // map was built, leaving it at [0, 0].
    if (!this._autoZoomEnabled) {
      if (!this._hasAutoZoomedOnce && this.homeCoords) {
        this._hasAutoZoomedOnce = true;
        this._resetView();
      }
      return;
    }

    const northEast = bounds.getNorthEast();
    const southWest = bounds.getSouthWest();

    // Every `hass` update and every hover on a strike ends up here. Refitting an unchanged view
    // would close the open tooltip and swallow a drag that has just started.
    const { clientWidth, clientHeight } = this._map.getContainer();
    const view = JSON.stringify([northEast, southWest, clientWidth, clientHeight]);
    if (view === this._fittedView) {
      return;
    }
    this._fittedView = view;

    const isRealBounds = !bounds.isEmpty() && (northEast.lng !== southWest.lng || northEast.lat !== southWest.lat);

    // First fit snaps directly instead of flying in from the initial view.
    const animate = this._hasAutoZoomedOnce;
    this._hasAutoZoomedOnce = true;

    if (isRealBounds) {
      zoomFunc = () => this._map!.fitBounds(bounds, { padding: 50, maxZoom: 15, animate });
    } else if (this.homeCoords) {
      const { lat: homeLat, lon: homeLon } = this.homeCoords;
      zoomFunc = () => {
        this._map!.jumpTo({ center: [homeLon, homeLat], zoom: this._map!.getZoom() });
      };
    }

    if (zoomFunc) {
      this._beginProgrammaticMapChange();
      zoomFunc();
    }
  }

  // Snaps to home at the configured zoom, for when there are no strike bounds to fit.
  private _resetView(): void {
    if (!this._map || !this.homeCoords) {
      return;
    }
    const { lat, lon } = this.homeCoords;
    this._beginProgrammaticMapChange();
    this._map.jumpTo({ center: [lon, lat], zoom: this._configuredZoom });
  }

  // `compact: true` alone doesn't start the attribution collapsed: MapLibre populates it
  // asynchronously (styledata), and that first population is what adds `maplibregl-compact`
  // *and* `-compact-show`. So collapse once it actually has content, not at init.
  private _collapseAttributionOnce(mapContainer: HTMLElement): void {
    if (!this._map) return;
    const collapse = () => {
      const attrib = mapContainer.querySelector('.maplibregl-ctrl-attrib');
      if (!attrib || attrib.classList.contains('maplibregl-attrib-empty')) return;
      attrib.classList.remove('maplibregl-compact-show');
      attrib.removeAttribute('open');
      this._map?.off('styledata', collapse);
      this._map?.off('sourcedata', collapse);
    };
    this._map.on('styledata', collapse);
    this._map.on('sourcedata', collapse);
  }

  // Marks the next camera movement(s) as programmatic rather than user-initiated, so the
  // zoomstart/movestart/dragstart listeners below don't mistake them for real interaction and
  // disable auto-zoom. Used both for our own fitBounds/jumpTo calls and for `_map.resize()` —
  // MapLibre can reposition the camera during a resize (e.g. on first layout, or whenever the
  // card's container size settles inside HA's grid), and that's just as capable of firing
  // move events as an explicit zoom.
  //
  // The clear is scheduled up front (not only from a moveend handler) because a resize with
  // nothing to reposition may not fire moveend at all — waiting for an event that might never
  // arrive would leave the guard stuck on forever. `_handleMapMoveEnd` reschedules the same
  // timer on every moveend it sees, so a call that *does* trigger movement (including
  // MapLibre's own multi-step settling for a single logical change) keeps the guard up until
  // motion actually stops, rather than clearing after just the first of several move events.
  private _beginProgrammaticMapChange(): void {
    if (!this._map) {
      return;
    }
    this._programmaticMapChange = true;
    this._map.getContainer().classList.add('interaction-disabled');
    this._scheduleProgrammaticMapChangeClear();
  }

  private _scheduleProgrammaticMapChangeClear(): void {
    if (this._programmaticChangeSettleTimer) {
      window.clearTimeout(this._programmaticChangeSettleTimer);
    }
    this._programmaticChangeSettleTimer = window.setTimeout(() => {
      this._programmaticChangeSettleTimer = undefined;
      this._programmaticMapChange = false;
      this._map?.getContainer().classList.remove('interaction-disabled');
    }, 150);
  }

  private _toggleLocked = (): void => {
    this._isLocked = !this._isLocked;
    this._applyLockedState();
  };

  // Disables MapLibre's camera handlers rather than `pointer-events: none` on the container:
  // the controls live in there too, and a locked map should still answer a hover on a strike.
  private _applyLockedState(): void {
    if (!this._map) return;

    const handlers = [
      this._map.dragPan,
      this._map.scrollZoom,
      this._map.doubleClickZoom,
      this._map.touchZoomRotate,
      this._map.touchPitch,
      this._map.dragRotate,
      this._map.boxZoom,
      this._map.keyboard,
    ];
    handlers.forEach((handler) => (this._isLocked ? handler.disable() : handler.enable()));

    // MapLibre keeps its grab cursor whatever the handlers do; the class drops it.
    this._map.getContainer().classList.toggle('map-locked', this._isLocked);
    this._mapTools?.setLocked(
      this._isLocked,
      localize(this.hass, `component.blc.card.map.${this._isLocked ? 'enable_interaction' : 'disable_interaction'}`),
    );
  }

  private _handleMapMoveEnd = (): void => {
    if (this._programmaticMapChange) {
      this._scheduleProgrammaticMapChangeClear();
    }
  };

  private _buildMarkerElement(html: string, wrapperClassName = ''): HTMLDivElement {
    const el = document.createElement('div');
    if (wrapperClassName) {
      el.className = wrapperClassName;
    }
    el.innerHTML = html;
    return el;
  }

  // Built through the DOM rather than `_buildMarkerElement`'s `innerHTML`: `map_marker_icon` is
  // free text from the user's YAML and must never be parsed as markup.
  private _buildStrikeMarkerElement(): HTMLDivElement {
    const wrapper = document.createElement('div');
    wrapper.className = 'strike-marker-wrapper';
    const marker = document.createElement('div');
    marker.className = 'strike-marker';
    wrapper.appendChild(marker);

    // `custom` keeps the standard filled circle and only swaps its icon; an unknown style
    // falls back to standard rather than rendering nothing.
    let icon: string | undefined = DEFAULT_STRIKE_ICON;
    switch (this.config.map_marker_style) {
      case 'crosshair':
        marker.classList.add('crosshair');
        icon = 'mdi:crosshairs';
        break;
      case 'plus':
        marker.classList.add('plus');
        icon = 'mdi:plus';
        break;
      case 'dot':
        marker.classList.add('dot');
        icon = undefined;
        break;
      case 'custom':
        icon = this.config.map_marker_icon?.trim() || DEFAULT_STRIKE_ICON;
        break;
    }
    if (icon) {
      const haIcon = document.createElement('ha-icon');
      haIcon.setAttribute('icon', icon);
      marker.appendChild(haIcon);
    }
    return wrapper;
  }

  private async _updateMapMarkers(): Promise<void> {
    if (!this._map) return;
    const maplibregl = await this._getMapLibre();
    if (!this._map || !this.isConnected) return;

    const bounds = new maplibregl.LngLatBounds();

    // Home marker
    if (this.homeCoords) {
      const { lat: homeLat, lon: homeLon } = this.homeCoords;
      if (!this._homeMarker) {
        const el = this._buildMarkerElement(`<div class="home-marker"><ha-icon icon="mdi:home"></ha-icon></div>`);
        const title = this.hass.states['zone.home'] ? entityDisplayName(this.hass, 'zone.home') : 'Home';
        el.title = title;
        el.setAttribute('aria-label', title);
        this._homeMarker = new maplibregl.Marker({ element: el }).setLngLat([homeLon, homeLat]).addTo(this._map);
      } else {
        this._homeMarker.setLngLat([homeLon, homeLat]);
      }
      bounds.extend([homeLon, homeLat]);
    } else if (this._homeMarker) {
      this._homeMarker.remove();
      this._homeMarker = undefined;
    }

    // Strikes
    const now = Date.now();
    const maxAgeMs = periodToMs(this.config.period);
    // The scale takes the strike's age (0..period), so the exponent really shapes the curve:
    // opacity = 1 - (age / period) ^ 0.7.
    const opacityScale = scalePow().exponent(0.7).domain([0, maxAgeMs]).range([1, 0]).clamp(true);

    const newStrikeIds = new Set(this.strikes.map((s) => s.id));
    const currentNewestStrike = this.strikes.length > 0 ? this.strikes[0] : null;

    const previousNewestId = this._newestStrikeId;

    // Add new markers and update existing ones. The age fade goes through `setOpacity`, never
    // `style.opacity`: MapLibre owns the marker element's opacity and rewrites it from its own
    // stored value on every render, so an inline value is gone by the next frame.
    this.strikes.forEach((strike, index) => {
      const isNewest = index === 0;
      const zIndex = this.strikes.length - index + (isNewest ? 1000 : 0);
      const opacity = opacityScale(now - strike.timestamp);
      if (!this._strikeMarkers.has(strike.id)) {
        const el = this._buildStrikeMarkerElement();
        el.style.zIndex = String(zIndex);
        // Looked up on hover: the marker outlives this strike object (same id, newer data).
        el.addEventListener('mouseenter', (e) =>
          this._showTooltip(e, this.strikes.find((s) => s.id === strike.id) ?? strike),
        );
        el.addEventListener('mousemove', (e) => this._moveTooltip(e));
        el.addEventListener('mouseleave', () => this._hideTooltip());

        const strikeMarker = new maplibregl.Marker({ element: el })
          .setLngLat([strike.longitude, strike.latitude])
          .setOpacity(opacity)
          .addTo(this._map!);

        this._strikeMarkers.set(strike.id, strikeMarker);
      } else {
        const existingMarker = this._strikeMarkers.get(strike.id);
        if (existingMarker) {
          existingMarker.setLngLat([strike.longitude, strike.latitude]);
          existingMarker.getElement().style.zIndex = String(zIndex);
          existingMarker.setOpacity(opacity);
        }
      }
      bounds.extend([strike.longitude, strike.latitude]);
    });

    // Remove old markers
    this._strikeMarkers.forEach((marker, id) => {
      if (!newStrikeIds.has(id)) {
        // Removing an element under the mouse fires no `mouseleave`.
        if (marker.getElement().matches(':hover')) this._hideTooltip();
        marker.remove();
        this._strikeMarkers.delete(id);
      }
    });

    // Update 'new-strike' class
    if (currentNewestStrike?.id !== previousNewestId) {
      if (previousNewestId) {
        this._strikeMarkers.get(previousNewestId)?.removeClassName(NEW_STRIKE_CLASS);
      }
      const newMarker = currentNewestStrike ? this._strikeMarkers.get(currentNewestStrike.id) : undefined;
      if (newMarker) {
        requestAnimationFrame(() => newMarker.addClassName(NEW_STRIKE_CLASS));
      }
    }

    this._newestStrikeId = currentNewestStrike ? currentNewestStrike.id : null;
    this._autoZoomMap(bounds);
  }

  // Built through the DOM rather than `_buildMarkerElement`'s `innerHTML`: the name and picture
  // come out of entity attributes and must never be parsed as markup.
  private _buildPersonMarkerElement(person: PersonLocation): HTMLDivElement {
    // MapLibre styles the element it is handed as `.maplibregl-marker` (`position: absolute`),
    // and the card's styles win over MapLibre's at equal specificity - so the root stays a bare
    // wrapper and the circle is nested, as with the home and strike markers.
    const wrapper = document.createElement('div');
    wrapper.className = 'person-marker-wrapper';
    wrapper.title = person.name;
    wrapper.setAttribute('aria-label', person.name);

    const marker = document.createElement('div');
    marker.className = 'person-marker';
    wrapper.appendChild(marker);

    if (person.picture) {
      const img = document.createElement('img');
      img.src = person.picture;
      img.alt = '';
      marker.appendChild(img);
    } else {
      const icon = document.createElement('ha-icon');
      icon.setAttribute('icon', 'mdi:account');
      marker.appendChild(icon);

      const initial = document.createElement('span');
      initial.className = 'person-initial';
      initial.textContent = person.name.trim().charAt(0).toUpperCase();
      marker.appendChild(initial);
    }
    return wrapper;
  }

  // Kept out of `_updateMapMarkers` so people never extend the auto-zoom bounds: one person far
  // from home would otherwise zoom the strikes out of view.
  private async _updatePersonMarkers(): Promise<void> {
    if (!this._map) return;
    const maplibregl = await this._getMapLibre();
    if (!this._map || !this.isConnected) return;

    const locations = this._personLocations;
    // Recorded here rather than by the caller: only past the guards above is the work actually
    // going to happen, and a signature banked before a bail would never be retried.
    this._appliedPersonSignature = BlitzortungMap._personSignature(locations);
    const seen = new Set<string>();

    for (const person of locations) {
      seen.add(person.entityId);
      const existing = this._personMarkers.get(person.entityId);
      if (existing) {
        existing.getElement().replaceChildren(...this._buildPersonMarkerElement(person).childNodes);
        existing.getElement().title = person.name;
        existing.getElement().setAttribute('aria-label', person.name);
        existing.setLngLat([person.lon, person.lat]);
        continue;
      }
      const marker = new maplibregl.Marker({ element: this._buildPersonMarkerElement(person) })
        .setLngLat([person.lon, person.lat])
        .addTo(this._map);
      this._personMarkers.set(person.entityId, marker);
    }

    this._personMarkers.forEach((marker, entityId) => {
      if (!seen.has(entityId)) {
        marker.remove();
        this._personMarkers.delete(entityId);
      }
    });
  }

  private _destroyMap(): void {
    if (this._resizeObserver) {
      this._resizeObserver.disconnect();
      this._resizeObserver = null;
    }
    if (this._programmaticChangeSettleTimer) {
      window.clearTimeout(this._programmaticChangeSettleTimer);
      this._programmaticChangeSettleTimer = undefined;
    }
    this._stopCoreTilesTokenRefresh();
    this._coreTilesToken = null;
    this._appliedDarkMode = undefined;
    this._programmaticMapChange = false;
    if (this._map) {
      try {
        this._map.remove();
      } catch (err) {
        console.warn('[Blitzortung Map] Error removing map:', err);
      }
      this._map = undefined;
      this._strikeMarkers.clear();
      this._personMarkers.clear();
      this._appliedPersonSignature = undefined;
      this._homeMarker = undefined;
      this._newestStrikeId = null;
      this._recenterButton = undefined;
      this._mapTools = undefined;
      this._userInteractedWithMap = false;
      this._hasAutoZoomedOnce = false;
      this._fittedView = undefined;
    }
  }

  private get _tileSourcePreference(): MapTileSource {
    return this.config.map_tile_source ?? 'auto';
  }

  private _coreTilesInstalled(): boolean {
    return this.hass?.config?.components?.includes(CORE_TILES_COMPONENT) === true;
  }

  /**
   * Decides which base map this init will use, fetching a first token for the core proxy.
   * Returns false to mean "fall back to OpenFreeMap": either the user asked for it, or
   * `map_tiles` is not there, or the token could not be fetched. Renewal is started by the
   * caller, after it has re-checked that the component is still connected — starting it here
   * would leak an interval when the card is detached while this await is in flight.
   */
  private async _useCoreTiles(): Promise<boolean> {
    const preference = this._tileSourcePreference;
    if (preference === 'openfreemap') {
      return false;
    }
    // `core` is a deliberate override, so it still tries when the component is not listed —
    // a failed token fetch below is what turns that into a fallback.
    if (preference === 'auto' && !this._coreTilesInstalled()) {
      return false;
    }
    return (await this._fetchCoreTilesToken()) !== null;
  }

  // A failed token fetch is a fallback, not a crash — and it warns once per component rather
  // than on every render, so a permanently unavailable proxy cannot flood the console.
  private async _fetchCoreTilesToken(): Promise<string | null> {
    try {
      const response = await this.hass.callWS<{ token?: string }>({ type: 'map_tiles/access_token' });
      if (!response?.token) {
        throw new Error('map_tiles/access_token returned no token');
      }
      this._coreTilesToken = response.token;
      return response.token;
    } catch (err) {
      // The current token, if any, is left alone: it stays valid for a while after rotating.
      this._warnCoreTilesFallback('Could not get a map_tiles token', err);
      return null;
    }
  }

  /**
   * Fetches Home Assistant's style and hands back a MapLibre-ready object, or null to mean
   * "fall back to OpenFreeMap" — the same fallback a failed token gets, and warned the same
   * once-per-component way.
   *
   * The style cannot simply be passed as a URL: MapLibre rejects relative URLs inside a style
   * outright (`Invalid sprite URL "/api/map_tiles/sprites/basics/sprites"`) and stops loading,
   * leaving an empty canvas with no tile, glyph or sprite request made. Home Assistant's own
   * frontend resolves those paths before handing the style over; so does this.
   */
  private async _loadCoreTilesStyle(styleUrl: string): Promise<MapStyle | null> {
    try {
      const response = await fetch(styleUrl);
      if (!response.ok) {
        throw new Error(`${styleUrl} responded ${response.status}`);
      }
      return this._resolveStyleUrls(await response.json()) as MapStyle;
    } catch (err) {
      this._warnCoreTilesFallback(`Could not load the map_tiles style ${styleUrl}`, err);
      return null;
    }
  }

  /**
   * Rewrites every instance-relative URL in a style to an absolute one: `glyphs`, `sprite`
   * (a string or, as Home Assistant sends it, an array of `{id, url}`), each source's `url`,
   * and any `tiles` a source lists directly.
   */
  private _resolveStyleUrls(style: StyleWithUrls): StyleWithUrls {
    const resolved: StyleWithUrls = { ...style };

    if (typeof style.glyphs === 'string') {
      resolved.glyphs = this._toAbsoluteUrl(style.glyphs);
    }
    if (typeof style.sprite === 'string') {
      resolved.sprite = this._toAbsoluteUrl(style.sprite);
    } else if (Array.isArray(style.sprite)) {
      resolved.sprite = style.sprite.map((entry: unknown) => {
        const sprite = entry as { url?: unknown };
        return typeof sprite?.url === 'string' ? { ...sprite, url: this._toAbsoluteUrl(sprite.url) } : entry;
      });
    }
    if (style.sources && typeof style.sources === 'object') {
      resolved.sources = Object.fromEntries(
        Object.entries(style.sources).map(([id, source]) => {
          const next = { ...source };
          if (typeof next.url === 'string') {
            next.url = this._toAbsoluteUrl(next.url);
          }
          if (Array.isArray(next.tiles)) {
            next.tiles = next.tiles.map((tile: unknown) =>
              typeof tile === 'string' ? this._toAbsoluteUrl(tile) : tile,
            );
          }
          return [id, next];
        }),
      );
    }

    return resolved;
  }

  /**
   * Resolves one style URL against this instance. Only paths are rewritten — an absolute URL
   * or a `data:` URI is already resolvable and is handed back untouched.
   *
   * Concatenation, deliberately, not `new URL(path, origin)`: the URL constructor
   * percent-encodes the placeholders MapLibre substitutes later, so `{fontstack}` becomes
   * `%7Bfontstack%7D` and the glyph and tile requests 404.
   */
  private _toAbsoluteUrl(url: string): string {
    return url.startsWith('/') ? `${window.location.origin}${url}` : url;
  }

  private _warnCoreTilesFallback(message: string, err: unknown): void {
    if (this._coreTilesWarned) {
      return;
    }
    this._coreTilesWarned = true;
    console.warn(`[Blitzortung Map] ${message}; using OpenFreeMap tiles instead.`, err);
  }

  private _startCoreTilesTokenRefresh(): void {
    this._stopCoreTilesTokenRefresh();
    this._coreTilesTokenTimer = window.setInterval(() => {
      void this._renewCoreTilesToken();
    }, CORE_TILES_TOKEN_REFRESH_MS);
  }

  // A failed renewal retries soon rather than a full interval later, while the old token still works.
  private async _renewCoreTilesToken(): Promise<void> {
    const timer = this._coreTilesTokenTimer;
    if ((await this._fetchCoreTilesToken()) !== null || timer === undefined || timer !== this._coreTilesTokenTimer) {
      return;
    }
    window.clearTimeout(this._coreTilesTokenRetryTimer);
    this._coreTilesTokenRetryTimer = window.setTimeout(() => {
      void this._renewCoreTilesToken();
    }, CORE_TILES_TOKEN_RETRY_MS);
  }

  private _stopCoreTilesTokenRefresh(): void {
    window.clearTimeout(this._coreTilesTokenRetryTimer);
    this._coreTilesTokenRetryTimer = undefined;
    if (this._coreTilesTokenTimer !== undefined) {
      window.clearInterval(this._coreTilesTokenTimer);
      this._coreTilesTokenTimer = undefined;
    }
  }

  // The proxy authenticates by query parameter only — an `Authorization: Bearer` header is
  // rejected with 401 — and MapLibre gives no other hook for per-request credentials.
  // Reading the token here (rather than baking it into the style) means a renewal takes
  // effect on the next request without rebuilding the map.
  private _transformRequest = (url: string): RequestParameters => {
    // Absolute first, unconditionally. `_resolveStyleUrls` only reaches URLs written in the
    // style document; the tile templates MapLibre reads out of the proxy's TileJSON at
    // runtime never pass through it and stay root-relative (`/api/map_tiles/vector/...`).
    // Tile requests are handed to the Web Worker, which this card constructs from a Blob URL
    // — and a `blob:` URL is a cannot-be-a-base URL, so resolving a relative URL against it
    // throws `Failed to construct 'Request'` and every vector tile ends up `errored` with the
    // map silently blank. This function runs on the main thread, before the URL is passed to
    // the worker, so absolutising here is what makes it resolvable there.
    const absolute = this._toAbsoluteUrl(url);
    if (this._coreTilesToken && this._isCoreTilesUrl(absolute)) {
      const separator = absolute.includes('?') ? '&' : '?';
      return { url: `${absolute}${separator}token=${encodeURIComponent(this._coreTilesToken)}` };
    }
    return { url: absolute };
  };

  // Not just the tiles: the style's TileJSON, glyphs and sprites are all served from the same
  // proxy and all 401 without a token. The path is what identifies them, not a prefix of the
  // string — callers pass an already-absolutised URL, but a relative one still resolves here.
  private _isCoreTilesUrl(url: string): boolean {
    try {
      return new URL(url, document.baseURI).pathname.startsWith(CORE_TILES_API_PREFIX);
    } catch {
      return false;
    }
  }

  private async _getMapLibre() {
    if (!this._maplibregl) {
      // v6 really does need its Web Worker as a separate file — it is no longer a string inside
      // the main bundle the way it was in v5. Without it MapLibre cannot parse vector tiles and
      // gives no sign of it: the style comes back with no sources and no layers, isStyleLoaded()
      // stays false, no tile request is made and nothing throws. `installMapLibreWorker` supplies
      // the worker from a blob built out of the bundled source; it must run before the first
      // `new maplibregl.Map(...)` below. Moving off v5 was not optional either —
      // GHSA-jrc7-96c5-q579 is a critical XSS sanitizer bypass there.
      const maplibregl = await import('maplibre-gl');
      installMapLibreWorker(maplibregl);
      this._maplibregl = maplibregl;
    }
    return this._maplibregl!;
  }

  private async _initMap(): Promise<void> {
    const mapContainer = this.shadowRoot?.querySelector('#map-container');
    if (
      !this.isConnected ||
      !mapContainer ||
      !(mapContainer instanceof HTMLElement) ||
      this._map ||
      this._isInitializingMap
    ) {
      return;
    }

    this._isInitializingMap = true;

    try {
      const maplibregl = await this._getMapLibre();

      if (!this.isConnected || this._map) {
        return;
      }

      // Re-verify container is still in DOM and is the same one
      const currentContainer = this.shadowRoot?.querySelector('#map-container');
      if (!currentContainer || currentContainer !== mapContainer) {
        return;
      }

      const darkMode = this._darkMode;

      const useCoreTiles = await this._useCoreTiles();
      if (!this.isConnected || this._map) {
        return;
      }

      // Both sides ship a real dark style, so the theme is a choice between two styles rather
      // than anything done to the rendered canvas. The proxy's style is fetched and resolved
      // here; OpenFreeMap's is a URL MapLibre can load by itself.
      const coreStyle = useCoreTiles
        ? await this._loadCoreTilesStyle(darkMode ? CORE_TILES_DARK_STYLE : CORE_TILES_LIGHT_STYLE)
        : null;
      if (!this.isConnected || this._map) {
        return;
      }
      if (coreStyle) {
        this._startCoreTilesTokenRefresh();
      } else {
        // Nothing under the proxy is being requested any more, so the token is not needed and
        // must not outlive the decision to fall back.
        this._coreTilesToken = null;
      }

      const style: MapStyle = coreStyle ?? (darkMode ? OPENFREEMAP_DARK_STYLE : OPENFREEMAP_LIGHT_STYLE);

      // Seed an initial center/zoom from home coordinates when known, so the first
      // auto-zoom (in _autoZoomMap) has a sensible zoom level to fall back to
      // instead of MapLibre's default zoom 0 (whole world).
      const initialCenter: [number, number] = this.homeCoords ? [this.homeCoords.lon, this.homeCoords.lat] : [0, 0];
      const initialZoom = this.homeCoords ? this._configuredZoom : 0;

      this._map = new maplibregl.Map({
        container: mapContainer,
        style,
        center: initialCenter,
        zoom: initialZoom,
        maxZoom: MAX_MAP_ZOOM,
        attributionControl: false,
        transformRequest: this._transformRequest,
      });
      // Recorded only once the map exists, so a failed construction cannot leave a theme
      // marked as applied and suppress the rebuild that a later theme switch needs.
      this._appliedDarkMode = darkMode;

      this._map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');
      this._collapseAttributionOnce(mapContainer);
      this._map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-left');

      // MapLibre sets `originalEvent` only for camera changes a person actually caused (drag,
      // wheel, touch, keyboard) — a more reliable signal than the programmatic-change guard
      // alone: a single resize can fire move events after the guard's settle window has
      // elapsed, which would otherwise be misread as real interaction and silently disable
      // auto-zoom. The guard still applies `interaction-disabled` (pointer-events: none)
      // during our own camera moves, so a real drag can't reach the map while one is running.
      const markUserInteracted = (event?: { originalEvent?: unknown }) => {
        if (!event?.originalEvent) return;
        this._userInteractedWithMap = true;
        this._updateRecenterButtonState();
      };
      this._map.on('zoomstart', markUserInteracted);
      this._map.on('movestart', markUserInteracted);
      this._map.on('dragstart', markUserInteracted);
      this._map.on('moveend', this._handleMapMoveEnd);

      const toolsControl = new MapToolsControl(
        () => {
          this._userInteractedWithMap = false;
          this._fittedView = undefined;
          // With auto-zoom on, _updateMapMarkers refits the strikes; with it off, nothing does.
          if (!this._autoZoomEnabled) {
            this._resetView();
          }
          this._updateMapMarkers();
          this._updateRecenterButtonState();
        },
        this._toggleLocked,
        localize(this.hass, 'component.blc.card.map.recenter'),
      );
      this._map.addControl(toolsControl, 'top-left');
      this._mapTools = toolsControl;
      this._recenterButton = toolsControl.getRecenterLink();
      this._isLocked = this.config.map_lock ?? false;
      this._applyLockedState();

      if (typeof ResizeObserver !== 'undefined') {
        this._resizeObserver = new ResizeObserver(() => {
          if (this._map) {
            this._beginProgrammaticMapChange();
            this._map.resize();
            this._updateMapMarkers();
          }
        });
        this._resizeObserver.observe(mapContainer);
      }

      this._beginProgrammaticMapChange();
      this._map.resize();
      this._updateMapMarkers();
      this._updatePersonMarkers();
      this._updateRecenterButtonState();
    } catch (err) {
      console.error('[Blitzortung Map] Failed to initialize map:', err);
      if (!this._map) {
        this._mapInitFailed = true;
        // Stops the token renewal started for a map that never came to be.
        this._destroyMap();
      }
    } finally {
      this._isInitializingMap = false;
    }
  }

  private _updateRecenterButtonState(): void {
    if (!this._recenterButton) {
      return;
    }

    // Active = the map still shows the view the card placed, so the button has nothing to do.
    const atCardsView = !this._userInteractedWithMap;
    const key = this._autoZoomEnabled
      ? atCardsView
        ? 'auto_zoom_enabled'
        : 'recenter_enable_auto_zoom'
      : atCardsView
        ? 'at_configured_view'
        : 'recenter_reset_zoom';
    const label = localize(this.hass, `component.blc.card.map.${key}`);

    this._recenterButton.classList.toggle('active', atCardsView);
    this._recenterButton.title = label;
    this._recenterButton.setAttribute('aria-label', label);
  }

  protected render() {
    const strikeColor = this.config.strike_color || 'var(--warning-color, #ffc107)';
    return html`<div id="map-container" class="map-container" style="--map-strike-color: ${strikeColor};"></div>`;
  }

  static styles = [maplibreCss, mapStyles];
}

customElements.define('blitzortung-map', BlitzortungMap);
