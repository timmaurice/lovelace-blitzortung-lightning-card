import { BlitzortungCardConfig, HomeAssistant, LayoutComponent, LayoutItem, NumberFormat } from './types';
import { localize, resolveLanguage } from './localize';

export const LAYOUT_COMPONENTS: readonly LayoutComponent[] = ['compass', 'radar', 'history', 'map'];
export const MAX_MAP_SPAN = 3;

/** Dispatches an event that crosses shadow roots, as Home Assistant and the card itself listen for. */
export function fireEvent(target: EventTarget, type: string, detail?: unknown): void {
  target.dispatchEvent(new CustomEvent(type, { detail, bubbles: true, composed: true }));
}

/** Wraps a click handler so Enter and Space trigger it too, for elements that are not native buttons. */
export const activateOnKey =
  <E extends Event>(handler: (e: E) => void) =>
  (e: KeyboardEvent): void => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    handler(e as unknown as E);
  };

/**
 * The switches that hid a tile before `card_layout` could (up to 1.19). They are migrated into
 * `card_layout` on load, which is now the only place a tile is shown or hidden.
 */
export const LEGACY_SHOW_KEYS: Record<LayoutComponent, keyof BlitzortungCardConfig> = {
  compass: 'show_compass',
  radar: 'show_radar',
  history: 'show_history_chart',
  map: 'show_map',
};

/**
 * Normalizes `card_layout` (`- map: {width: half, span: 2}`) into a flat list. Unknown and
 * repeated components are dropped rather than rejected, so a hand-edited typo hides one tile
 * instead of breaking the card. Returns `undefined` when the card uses the classic layout.
 */
export function parseCardLayout(layout: BlitzortungCardConfig['card_layout']): LayoutItem[] | undefined {
  if (!Array.isArray(layout)) return undefined;
  const items: LayoutItem[] = [];
  for (const entry of layout) {
    if (!entry || typeof entry !== 'object') continue;
    const component = Object.keys(entry)[0] as LayoutComponent | undefined;
    if (!component || !LAYOUT_COMPONENTS.includes(component) || items.some((i) => i.component === component)) {
      continue;
    }
    const options = entry[component] ?? {};
    const width = options.width === 'half' ? 'half' : 'full';
    const span =
      component === 'map' && width === 'half'
        ? Math.min(Math.max(Math.round(Number(options.span)) || 1, 1), MAX_MAP_SPAN)
        : 1;
    items.push({ component, width, span });
  }
  return items;
}

/**
 * The layout for a section order as the card used before `card_layout` (`card_section_order`,
 * up to 1.18): compass and radar side by side - or each full width when the other is switched
 * off - and everything else full width. Without an order, this is the default layout.
 */
export function layoutFromSectionOrder(
  config: Partial<BlitzortungCardConfig>,
  order: readonly unknown[] = ['compass_radar', 'history_chart', 'map'],
): LayoutItem[] {
  const pair = config.show_compass !== false && config.show_radar !== false ? 'half' : 'full';
  const items: LayoutItem[] = [];
  for (const section of order) {
    if (section === 'compass_radar') {
      items.push({ component: 'compass', width: pair, span: 1 }, { component: 'radar', width: pair, span: 1 });
    } else if (section === 'history_chart') {
      items.push({ component: 'history', width: 'full', span: 1 });
    } else if (section === 'map') {
      items.push({ component: 'map', width: 'full', span: 1 });
    }
  }
  return items;
}

export function serializeLayout(items: LayoutItem[]): NonNullable<BlitzortungCardConfig['card_layout']> {
  return items.map(({ component, width, span }) => ({
    [component]: component === 'map' && width === 'half' && span > 1 ? { width, span } : { width },
  }));
}

// A layout matching the default is not written out, so a card keeps following the default.
export function isDefaultLayout(items: LayoutItem[], config: Partial<BlitzortungCardConfig>): boolean {
  return JSON.stringify(serializeLayout(items)) === JSON.stringify(serializeLayout(layoutFromSectionOrder(config)));
}

/**
 * Converts degrees to radians.
 * @param degrees The angle in degrees.
 * @returns The angle in radians.
 */
function toRad(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

/**
 * Converts radians to degrees.
 * @param radians The angle in radians.
 * @returns The angle in degrees.
 */
function toDeg(radians: number): number {
  return (radians * 180) / Math.PI;
}

/**
 * Calculates the destination point given a starting point, distance, and bearing.
 * @param lat1 Latitude of the starting point.
 * @param lon1 Longitude of the starting point.
 * @param distanceKm Distance to the destination in kilometers.
 * @param bearingDeg Bearing in degrees from the north.
 * @returns An object with latitude and longitude of the destination point.
 */
export function destinationPoint(
  lat1: number,
  lon1: number,
  distanceKm: number,
  bearingDeg: number,
): { latitude: number; longitude: number } {
  const R = 6371; // Earth radius in km
  const δ = distanceKm / R; // angular distance
  const θ = toRad(bearingDeg);
  const φ1 = toRad(lat1);
  const λ1 = toRad(lon1);

  const φ2 = Math.asin(Math.sin(φ1) * Math.cos(δ) + Math.cos(φ1) * Math.sin(δ) * Math.cos(θ));

  const λ2 = λ1 + Math.atan2(Math.sin(θ) * Math.sin(δ) * Math.cos(φ1), Math.cos(δ) - Math.sin(φ1) * Math.sin(φ2));

  return {
    latitude: toDeg(φ2),
    longitude: toDeg(λ2),
  };
}

/**
 * Calculates the azimuth (bearing) from one geographic point to another.
 * @param lat1 Latitude of the starting point.
 * @param lon1 Longitude of the starting point.
 * @param lat2 Latitude of the destination point.
 * @param lon2 Longitude of the destination point.
 * @returns The azimuth in degrees (0-360).
 */
export function calculateAzimuth(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const lat1Rad = toRad(lat1);
  const lat2Rad = toRad(lat2);
  const dLon = toRad(lon2 - lon1);
  const y = Math.sin(dLon) * Math.cos(lat2Rad);
  const x = Math.cos(lat1Rad) * Math.sin(lat2Rad) - Math.sin(lat1Rad) * Math.cos(lat2Rad) * Math.cos(dLon);
  let bearing = Math.atan2(y, x);
  bearing = toDeg(bearing);
  return (bearing + 360) % 360;
}

/**
 * Calculates the distance between two geographic points using the Haversine formula.
 * @param lat1 Latitude of the first point.
 * @param lon1 Longitude of the first point.
 * @param lat2 Latitude of the second point.
 * @param lon2 Longitude of the second point.
 * @returns The distance in kilometers.
 */
export function calculateDistance(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371; // Earth radius in km

  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);

  const φ1 = toRad(lat1);
  const φ2 = toRad(lat2);

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(φ1) * Math.cos(φ2) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return R * c; // Distance in km
}

const KM_PER_MILE = 1.609344;

/**
 * Converts a distance in kilometers to the given display unit. Only 'mi' is converted;
 * any other unit (including the default 'km') is returned unchanged.
 * @param km The distance in kilometers.
 * @param unit The unit to convert to, as reported by the distance entity (e.g. 'km', 'mi').
 * @returns The distance expressed in `unit`.
 */
export function convertDistance(km: number, unit: string): number {
  return unit === 'mi' ? km / KM_PER_MILE : km;
}

/** The time window a `period` covers, in milliseconds. Radar, map and history all use it. */
export function periodToMs(period: BlitzortungCardConfig['period']): number {
  return (period === '15m' ? 15 : period === '30m' ? 30 : 60) * 60 * 1000;
}

/**
 * The inverse of {@link convertDistance}: converts a distance expressed in `unit` back to
 * kilometers. Used to turn a user-entered distance (e.g. a mile-denominated radius) back into
 * the kilometers strike distances are always computed in.
 * @param distance The distance expressed in `unit`.
 * @param unit The unit `distance` is expressed in (e.g. 'km', 'mi').
 * @returns The distance in kilometers.
 */
export function convertToKm(distance: number, unit: string): number {
  return unit === 'mi' ? distance * KM_PER_MILE : distance;
}

/**
 * Converts an angle in degrees to a compass direction string (e.g., 'NNE').
 * @param hass The HomeAssistant object for localization.
 * @param angle The angle in degrees.
 * @returns The localized compass direction.
 */
export function getDirection(hass: HomeAssistant, angle: number | undefined): string {
  if (typeof angle !== 'number' || isNaN(angle)) {
    return '';
  }
  const directionKeys = [
    'N',
    'NNE',
    'NE',
    'ENE',
    'E',
    'ESE',
    'SE',
    'SSE',
    'S',
    'SSW',
    'SW',
    'WSW',
    'W',
    'WNW',
    'NW',
    'NNW',
  ];
  if (angle < 0) {
    angle = 360 + angle;
  }
  const index = Math.round((angle % 360) / 22.5) % 16;
  const key = directionKeys[index];
  return localize(hass, `component.blc.card.directions.${key}`);
}

// The locales HA itself formats each explicit `number_format` choice with. `language` and
// `system` are resolved separately in `formatNumber`, since neither maps to a fixed tag.
const NUMBER_FORMAT_LOCALES: Partial<Record<NumberFormat, string[]>> = {
  comma_decimal: ['en-US', 'en'],
  decimal_comma: ['de-DE', 'de'],
  quote_decimal: ['de-CH'],
  space_comma: ['fr-FR', 'fr'],
};

/**
 * Formats a number the way Home Assistant would, so that e.g. a German UI renders `10,5` rather
 * than `10.5`.
 *
 * The user's `hass.locale.number_format` preference wins, because it exists precisely so the
 * number format can differ from the UI language; only `language` (the default) follows the
 * active language, and `none` opts out of localized formatting entirely. Grouping separators are
 * deliberately left on for every localized format, matching how HA renders sensor values: a
 * 1500 km distance reads `1.500,0` on a German UI, not `1500,0`.
 *
 * @param hass The HomeAssistant object, used to resolve the number format and active language.
 * @param value The number to format.
 * @param maximumFractionDigits Maximum number of decimals to render.
 * @param minimumFractionDigits Minimum number of decimals to render.
 * @returns The localized string representation of `value`.
 */
export function formatNumber(
  hass: HomeAssistant | undefined,
  value: number,
  maximumFractionDigits = 1,
  minimumFractionDigits = 0,
): string {
  const numberFormat = hass?.locale?.number_format;
  const options: Intl.NumberFormatOptions = { maximumFractionDigits, minimumFractionDigits };
  try {
    if (numberFormat === 'none') {
      // Opted out: a plain decimal point and no grouping, while keeping the caller's decimals.
      return new Intl.NumberFormat('en', { ...options, useGrouping: false }).format(value);
    }
    if (numberFormat === 'system') {
      // Omitting the locale is exactly what "system" means: whatever the browser/OS is set to.
      return new Intl.NumberFormat(undefined, options).format(value);
    }
    const locales = NUMBER_FORMAT_LOCALES[numberFormat ?? 'language'] ?? resolveLanguage(hass);
    return new Intl.NumberFormat(locales, options).format(value);
  } catch {
    // An unknown/invalid language tag throws a RangeError. Fall back to English, as HA does,
    // rather than `toFixed`, which would ignore `minimumFractionDigits` and so render `2.0` where
    // every other path renders `2`.
    return new Intl.NumberFormat('en', options).format(value);
  }
}

// The number of decimals a numeric state string carries, e.g. 2 for "12.50".
function stateDecimals(state: string): number {
  const dot = state.indexOf('.');
  return dot === -1 ? 0 : Math.min(state.length - dot - 1, 20);
}

/**
 * Formats a numeric entity state for display next to a unit or glyph the card draws itself.
 *
 * `hass.formatEntityState` can't be used for that: it returns the value and the entity's unit as
 * one string, so the compass would render `12.5 km km`, or a counter's unit in front of its ⚡.
 * This mirrors what it does for the number: the user's number format (via {@link formatNumber}),
 * and the entity's display precision when one is set. Without one, `defaultDigits` applies if the
 * caller has a fixed layout to keep (the compass distance always shows one decimal), and otherwise
 * the decimals the state itself carries, which is HA's own default for an entity without a
 * display precision.
 *
 * @param hass The HomeAssistant object.
 * @param entityId The entity whose state to format.
 * @param defaultDigits Decimals to render when the entity has no display precision.
 * @returns The formatted number, or `undefined` if the entity is missing or not numeric, so the
 *   caller keeps its own handling of `unknown`, `unavailable` and the like.
 */
export function formatEntityNumber(hass: HomeAssistant, entityId: string, defaultDigits?: number): string | undefined {
  const state = hass.states[entityId]?.state;
  if (state === undefined || state.trim() === '') return undefined;
  const value = Number(state);
  if (!Number.isFinite(value)) return undefined;
  const digits = hass.entities?.[entityId]?.display_precision ?? defaultDigits ?? stateDecimals(state);
  return formatNumber(hass, value, digits, digits);
}

/**
 * An entity's display name through `hass.formatEntityName`, the helper HA's own cards name
 * entities with. A hass object without it falls back to the friendly name; the entity id is
 * the last resort, also for an entity HA doesn't know.
 */
export function entityDisplayName(hass: Pick<HomeAssistant, 'states' | 'formatEntityName'>, entityId: string): string {
  const stateObj = hass.states[entityId];
  if (!stateObj) return entityId;
  return hass.formatEntityName?.(stateObj, undefined) || stateObj.attributes.friendly_name || entityId;
}

/** Normalises a CSS length from config: a bare number (e.g. `400` or `"400"`) means pixels. */
export function normalizeCssLength(value: unknown): string | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? `${value}px` : undefined;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return /^[+-]?(\d+\.?\d*|\.\d+)$/.test(trimmed) ? `${trimmed}px` : trimmed;
}
