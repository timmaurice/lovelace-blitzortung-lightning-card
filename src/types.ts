// By defining the types locally, we make the card self-contained and avoid
// dependency conflicts that can cause issues with the visual editor.

/** A strike as the card shows it. `id` is the geo_location entity id (sample strikes get their own). */
export interface Strike {
  id: string;
  distance: number;
  azimuth: number;
  timestamp: number;
  latitude: number;
  longitude: number;
}

export interface HassEntity {
  entity_id: string;
  state: string;
  attributes: {
    [key: string]: unknown;
    friendly_name?: string;
    unit_of_measurement?: string;
  };
  last_changed?: string;
  last_updated?: string;
}

/**
 * The user's number-format preference (HA profile > "Number format"). It exists so the number
 * format can be decoupled from the UI language, so it must be honoured rather than derived from
 * `locale.language`. `none` means "do not localize numbers at all".
 */
export type NumberFormat =
  'language' | 'system' | 'comma_decimal' | 'decimal_comma' | 'quote_decimal' | 'space_comma' | 'none';

export interface HomeAssistant {
  states: { [entity_id: string]: HassEntity };
  themes: {
    darkMode: boolean;
    [key: string]: unknown;
  };
  language: string;
  // Present since HA 2023.x; the number/date formatting locale, which can differ from `language`.
  locale?: {
    language: string;
    number_format?: NumberFormat;
    [key: string]: unknown;
  };
  config: {
    latitude: number;
    longitude: number;
    // The integrations this instance has loaded. Used to detect `map_tiles` (HA 2026.9+),
    // which proxies OpenStreetMap tiles through the user's own instance.
    components?: string[];
    [key: string]: unknown;
  };
  // The entity registry's display entries. `display_precision` is the per-entity "Display
  // precision" the user (or the integration's suggested precision) picked, which HA's own
  // `formatEntityState` honours - so the card honours it for the entity states it shows.
  entities?: {
    [entity_id: string]: {
      display_precision?: number;
      [key: string]: unknown;
    };
  };
  callApi<T>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    parameters?: Record<string, unknown>,
    // The 'secure' parameter was added in HA 2024.7. Making it optional
    secure?: boolean,
  ): Promise<T>;
  callWS<T>(msg: { type: string; [key: string]: unknown }): Promise<T>;
  // HA 2026.4+. hacs.json requires newer, but a hass object that predates it must not break the card.
  formatEntityName?(
    stateObj: HassEntity,
    name: string | EntityNameItem | EntityNameItem[] | undefined,
    options?: EntityNameOptions,
  ): string;
}

// Mirrors the frontend's entity_name_config.ts, the shape hass.formatEntityName accepts.
export type EntityNameItem =
  { type: 'floor' | 'area' | 'parent_device' | 'device' | 'entity' } | { type: 'text'; text: string };

export interface EntityNameOptions {
  separator?: string;
}

/**
 * Where the base map's tiles come from. `auto` uses Home Assistant's own `map_tiles` proxy
 * when that integration is loaded and falls back to OpenFreeMap otherwise; `core` and
 * `openfreemap` force one or the other.
 */
export type MapTileSource = 'auto' | 'core' | 'openfreemap';

export type LayoutComponent = 'compass' | 'radar' | 'history' | 'map';

export interface LayoutItemOptions {
  width?: 'half' | 'full';
  // Only read for a half-width map: how many grid rows, i.e. tiles beside it, it spans.
  span?: number;
}

export interface LayoutItem {
  component: LayoutComponent;
  width: 'half' | 'full';
  span: number;
}

export interface LovelaceCardConfig {
  type: string;
  [key: string]: unknown;
}

export interface BlitzortungCardConfig extends LovelaceCardConfig {
  distance_entity: string;
  counter_entity: string;
  azimuth_entity: string;
  lightning_detection_radius: number;
  location_zone_entity?: string;
  period?: '15m' | '30m' | '1h';
  /** @deprecated Up to 1.19; migrated on load into the tile's absence from `card_layout`. */
  show_compass?: boolean;
  /** @deprecated Up to 1.19; migrated on load into the tile's absence from `card_layout`. */
  show_radar?: boolean;
  grid_color?: string;
  font_color?: string;
  strike_color?: string;
  show_grid_labels?: boolean;
  /** @deprecated Up to 1.19; migrated on load into the tile's absence from `card_layout`. */
  show_history_chart?: boolean;
  /** @deprecated Up to 1.19; migrated on load into the tile's absence from `card_layout`. */
  show_map?: boolean;
  map_theme_mode?: 'auto' | 'light' | 'dark';
  map_tile_source?: MapTileSource;
  map_auto_zoom?: boolean;
  map_zoom?: number;
  map_height?: string;
  map_marker_style?: 'standard' | 'crosshair' | 'plus' | 'dot' | 'custom';
  /** Any icon `ha-icon` resolves (`mdi:…` or a custom icon set's prefix); used by the `custom` marker style. */
  map_marker_icon?: string;
  map_person_entities?: string[];
  map_lock?: boolean;
  title?: string;
  card_layout?: Partial<Record<LayoutComponent, LayoutItemOptions | null>>[];
  history_chart_bar_color?: string;
  invert_history_direction?: boolean;
  always_show_full_card?: boolean;
}

export interface LovelaceCardEditor extends HTMLElement {
  hass?: HomeAssistant;
  setConfig(config: LovelaceCardConfig): void;
}

export interface WindowWithCards extends Window {
  customCards?: Array<{
    type: string;
    name: string;
    description: string;
    documentationURL: string;
    preview?: boolean;
    getEntitySuggestion?: (hass: HomeAssistant, entityId: string) => { config: Record<string, unknown> } | null;
  }>;
}
