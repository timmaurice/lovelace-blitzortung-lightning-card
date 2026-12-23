import { LitElement, TemplateResult, html, nothing } from 'lit';
import { property, state } from 'lit/decorators.js';
import { repeat } from 'lit/directives/repeat.js';
import { styleMap } from 'lit/directives/style-map.js';
import { BlitzortungCardConfig, HomeAssistant, LayoutComponent, LayoutItem, Strike, WindowWithCards } from './types';

// Statically import the editor to bundle it into a single file.
import sampleStrikes from './sample.json';
import './editor';
import './components/compass';
import './components/radar-chart';
import './components/history-chart';
import './components/map';
import { migrateConfig } from './config-migration';

import { localize } from './localize';
import {
  activateOnKey,
  calculateAzimuth,
  getDirection,
  destinationPoint,
  calculateDistance,
  convertDistance,
  convertToKm,
  entityDisplayName,
  formatEntityNumber,
  formatNumber,
  layoutFromSectionOrder,
  normalizeCssLength,
  periodToMs,
  parseCardLayout,
} from './utils';
import cardStyles from './styles/blitzortung-lightning-card.scss';

const GEO_LOCATION_PREFIX = 'geo_location.lightning_strike_';

const BLITZORTUNG_SOURCE = 'blitzortung';
// Minimum time between 90-day statistics queries triggered by unrelated hass updates.
const STATS_REFRESH_INTERVAL_MS = 10 * 60 * 1000;
// Minimum time between history queries triggered by counter changes (one per strike in a storm).
const HISTORY_REFRESH_INTERVAL_MS = 30 * 1000;

// We filter for entities with lat/lon, so we can make them non-optional here for better type safety.

export class BlitzortungLightningCard extends LitElement {
  @property({ attribute: false }) public hass!: HomeAssistant;
  @state() private _config!: BlitzortungCardConfig;
  @state() private _compassAngle: number | undefined = undefined;
  @state() private _tooltip: { visible: boolean; content: TemplateResult | typeof nothing; x: number; y: number } = {
    visible: false,
    content: nothing,
    x: 0,
    y: 0,
  };
  @state() private _historyData: Array<{ timestamp: number; value: number }> = [];
  @state() private _lastStrikeInformation: { time: Date | null; total: number | null } = { time: null, total: null };
  @state() private _strikes: Strike[] = [];
  @state() private _displayedSampleStrikes: Strike[] = [];
  @state() private _demoHelpVisible = false;
  private _sampleStrikeTimer: number | undefined;
  private _editMode: boolean = false;

  private _cardJustConnected = false;
  private _last90DayFetchAt = 0;
  private _noStrikesShown = false;
  private _lastHistoryFetchAt = 0;
  // The entity and period the history was last fetched for; undefined while the tile is not placed.
  private _historyKey: string | undefined;
  private _historyFetchTimer: number | undefined;
  private _historyRequestSeq = 0;
  private _historyAppliedSeq = 0;
  private _contentResizeObserver: ResizeObserver | undefined;
  private _alignedContent: Element | null | undefined;
  private _alignedTileCount = 0;

  public setConfig(rawConfig: Record<string, unknown>): void {
    if (!rawConfig) {
      throw new Error('Invalid configuration');
    }

    const { config } = migrateConfig(rawConfig);

    const requiredEntities = ['distance_entity', 'counter_entity', 'azimuth_entity'] as const;
    const missingKeys = requiredEntities.filter((key) => !config[key]);

    if (missingKeys.length > 0) {
      throw new Error(`The following required configuration options are missing: ${missingKeys.join(', ')}`);
    }

    if (config.lightning_detection_radius === undefined) {
      throw new Error(`The 'lightning_detection_radius' (numeric) configuration option is required.`);
    }

    // Deliberately not mutated with a default `card_layout`: the editor reads this config back
    // out, so injecting the default here would write it into the user's saved YAML.
    this._config = config as BlitzortungCardConfig;
  }

  connectedCallback(): void {
    super.connectedCallback();
    this._cardJustConnected = true;
    // Add a listener to handle when the tab's visibility changes
    document.addEventListener('visibilitychange', this._handleVisibilityChange);
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    document.removeEventListener('visibilitychange', this._handleVisibilityChange);
    this._stopSampleStrikeAnimation();
    clearTimeout(this._historyFetchTimer);
    this._historyFetchTimer = undefined;
    this._contentResizeObserver?.disconnect();
    this._contentResizeObserver = undefined;
    this._alignedContent = undefined;
  }

  /**
   * Compass and radar are at most 220px wide, so centred in a half of a wide card they drift far
   * apart. Each is pushed towards the middle of the card instead. Which side that is depends on
   * the column the grid placed it in, which only the browser knows - any tile order can put the
   * compass on either side - so it is read back after layout rather than derived from the config.
   */
  private _alignSquareTiles = (): void => {
    const content = this.shadowRoot?.querySelector<HTMLElement>('.card-content');
    if (!content) return;
    const box = content.getBoundingClientRect();
    const middle = box.left + box.width / 2;
    for (const tile of Array.from(content.children) as HTMLElement[]) {
      if (tile.localName !== 'blitzortung-compass' && !tile.classList.contains('radar-chart')) continue;
      const rect = tile.getBoundingClientRect();
      const side =
        !tile.classList.contains('half') || !rect.width ? null : rect.left + rect.width / 2 < middle ? 'left' : 'right';
      if (side) tile.dataset.column = side;
      else delete tile.dataset.column;
    }
  };

  /**
   * Called when the card is in edit mode.
   * @param editMode True if the card is in edit mode.
   */
  public set editMode(editMode: boolean) {
    this._editMode = editMode;
    if (editMode) {
      // Without hass there is no home to place the samples around; willUpdate starts it once hass arrives.
      if (this.hass) this._startSampleStrikeAnimation();
    } else {
      this._stopSampleStrikeAnimation();
      this._displayedSampleStrikes = [];
      this._demoHelpVisible = false;
    }
    this.requestUpdate(); // Request an update to re-render with the new mode
  }

  private _toggleDemoHelp(e: Event): void {
    e.stopPropagation();
    this._demoHelpVisible = !this._demoHelpVisible;
  }

  private _handleVisibilityChange = (): void => {
    if (document.visibilityState === 'visible') {
      // The tab has become visible. A small timeout allows the browser to
      // settle before we force a redraw. This prevents issues with animations
      setTimeout(() => {
        if (this.isConnected && this._config) {
          if (this._editMode) {
            this._startSampleStrikeAnimation();
          }
          // The components will re-render themselves via their `updated` hooks.
          this.requestUpdate();
        }
      }, 100); // 100ms delay is a safe value
    } else {
      // Tab is not visible, stop animation to save resources
      if (this._editMode) {
        this._stopSampleStrikeAnimation();
      }
    }
  };

  private _startSampleStrikeAnimation(): void {
    this._stopSampleStrikeAnimation();
    this._displayedSampleStrikes = [];
    const allSampleStrikes = [...this._getSampleStrikes()].reverse(); // Oldest first.

    let index = 0;
    const addStrike = () => {
      if (!this._editMode) {
        this._stopSampleStrikeAnimation();
        return;
      }

      let strikeToAdd: Strike | undefined;
      while (index < allSampleStrikes.length) {
        const currentStrike = allSampleStrikes[index];
        if (currentStrike.distance <= this._getDetectionRadiusKm()) {
          strikeToAdd = currentStrike;
          index++;
          break;
        }
        index++; // Skip this strike if it's outside the radius
      }

      if (!strikeToAdd) {
        this._stopSampleStrikeAnimation();
        return;
      }

      // Create a new array with the new strike at the beginning
      const newStrikes = [strikeToAdd, ...this._displayedSampleStrikes];

      // Re-calculate all timestamps to simulate aging
      const now = Date.now();
      this._displayedSampleStrikes = newStrikes.map((strike, strikeIndex) => ({
        ...strike,
        timestamp: now - strikeIndex * 60_000, // 1 minute older for each previous strike
      }));
    };

    // Add first strike immediately to start the animation
    addStrike();
    this._sampleStrikeTimer = window.setInterval(addStrike, 2000); // Add a new strike every 2 seconds
  }

  private _stopSampleStrikeAnimation(): void {
    if (this._sampleStrikeTimer) {
      clearInterval(this._sampleStrikeTimer);
      this._sampleStrikeTimer = undefined;
    }
  }

  public static getConfigElement() {
    // The editor element itself will handle waiting for any necessary components.
    // We return it immediately to prevent deadlocks.
    return document.createElement('blitzortung-lightning-card-editor');
  }

  protected willUpdate(changedProperties: Map<string | number | symbol, unknown>): void {
    if (!this._config || !this.hass) return;

    const hassChanged = changedProperties.has('hass');
    const configChanged = changedProperties.has('_config');
    const sampleStrikesChanged = this._editMode && changedProperties.has('_displayedSampleStrikes');
    const shouldUpdateVisuals = hassChanged || configChanged || sampleStrikesChanged;

    if (hassChanged && changedProperties.get('hass') === undefined && this._editMode) {
      this._startSampleStrikeAnimation();
    }

    // Synchronous, so the render that follows already uses the new strikes (no second render).
    if (hassChanged || configChanged) {
      this._strikes = this._getRecentStrikes();
    }

    if (shouldUpdateVisuals) {
      const { azimuth } = this._getCompassDisplayData(this._getStrikesToShow());
      const newAzimuth = parseFloat(azimuth);

      if (!isNaN(newAzimuth)) {
        if (this._compassAngle === undefined) {
          this._compassAngle = newAzimuth;
        } else {
          const currentAngle = this._compassAngle;
          const normalizedCurrentAngle = ((currentAngle % 360) + 360) % 360;

          let diff = newAzimuth - normalizedCurrentAngle;
          if (diff > 180) diff -= 360;
          else if (diff < -180) diff += 360;

          this._compassAngle += diff;
        }
      } else {
        this._compassAngle = undefined;
      }
    }
  }

  private get _periodMs(): number {
    return periodToMs(this._config.period);
  }

  // Distances are displayed in whatever unit the distance entity reports, so that a user whose
  // Home Assistant is set to Imperial sees (and configures) everything in miles.
  private _resolveDistanceUnit(): string {
    return (this.hass.states[this._config.distance_entity]?.attributes.unit_of_measurement as string) ?? 'km';
  }

  // `lightning_detection_radius` is entered in the display unit, but strike distances are always
  // computed in km, so the radius has to be normalized before it can be compared against them.
  private _getDetectionRadiusKm(): number {
    return convertToKm(this._config.lightning_detection_radius, this._resolveDistanceUnit());
  }

  private _getHomeCoordinates(): { lat: number; lon: number } | null {
    // Priority 1: A specific zone entity is configured
    if (this._config.location_zone_entity && this.hass.states[this._config.location_zone_entity]) {
      const zone = this.hass.states[this._config.location_zone_entity];
      if (zone.attributes.latitude != null && zone.attributes.longitude != null) {
        return { lat: zone.attributes.latitude as number, lon: zone.attributes.longitude as number };
      }
    }

    // Priority 2: Fallback to Home Assistant default
    const homeZone = this.hass.states['zone.home'];
    const lat = (homeZone?.attributes.latitude as number) ?? this.hass.config.latitude;
    const lon = (homeZone?.attributes.longitude as number) ?? this.hass.config.longitude;

    if (lat != null && lon != null) {
      const coords = { lat, lon };
      return coords;
    }
    return null;
  }

  private _getSampleStrikes(): Strike[] {
    const homeCoords = this._getHomeCoordinates();
    if (!homeCoords) return [];
    const strikes = sampleStrikes.map((strike, index) => {
      const dest = destinationPoint(homeCoords.lat, homeCoords.lon, strike.distance, strike.azimuth);

      return {
        ...strike,
        id: `sample-${index}`,
        timestamp: 0, // Placeholder, will be set dynamically in the animation
        latitude: dest.latitude,
        longitude: dest.longitude,
      };
    });
    return strikes;
  }

  private _getStrikesToShow(): Strike[] {
    if (this._editMode && this._strikes.length === 0) {
      return this._displayedSampleStrikes;
    }
    return this._strikes;
  }

  /**
   * Whether there's data to justify the full compass/radar/history/map layout, versus the
   * short "no strikes" message. Shared by `render()` and `getCardSize()` so the advertised
   * Sections-grid footprint (see `getGridOptions`) matches what's actually on screen instead
   * of always reserving room for the full layout.
   */
  private _hasContentToShow(): boolean {
    if (!this.hass || !this._config) {
      return true;
    }
    if (this._config.always_show_full_card) {
      return true;
    }
    const strikesToShow = this._getStrikesToShow();
    const count = this._getCompassDisplayData(strikesToShow).count;
    const numericCount = parseInt(count, 10);
    return strikesToShow.length > 0 && !isNaN(numericCount) && numericCount > 0;
  }

  /**
   * Whether the history chart section actually renders, versus being skipped for want of data.
   * Shared by `render()` and `getCardSize()` so the latter doesn't reserve space for a chart
   * that isn't there yet (e.g. before the initial history fetch resolves).
   */
  private _hasHistoryChartToShow(): boolean {
    if (!this._config) {
      return true;
    }
    if (!this._isPlaced('history')) {
      return false;
    }
    return this._historyData.length > 1 || this._editMode || !!this._config.always_show_full_card;
  }

  // The tiles placed in the layout, which is the only place a tile is shown or hidden.
  private _placedTiles(): LayoutItem[] {
    if (!this._config) return [];
    return parseCardLayout(this._config.card_layout) ?? layoutFromSectionOrder(this._config);
  }

  private _isPlaced(component: LayoutComponent): boolean {
    return this._placedTiles().some((item) => item.component === component);
  }

  /**
   * The tiles that actually render. A history chart without data yet is left out entirely so
   * the grid's dense flow closes the gap instead of leaving an empty cell.
   */
  private _layoutItems(): LayoutItem[] {
    return this._placedTiles().filter((item) => item.component !== 'history' || this._hasHistoryChartToShow());
  }

  private _getRecentStrikes(): Strike[] {
    const now = Date.now();
    const oldestTimestamp = now - this._periodMs;

    const homeCoords = this._getHomeCoordinates();
    if (!homeCoords) return [];
    const { lat: homeLat, lon: homeLon } = homeCoords;

    return Object.values(this.hass.states)
      .filter(
        (entity) =>
          entity &&
          entity.entity_id.startsWith(GEO_LOCATION_PREFIX) &&
          entity.attributes.source === BLITZORTUNG_SOURCE &&
          entity.attributes.latitude != null &&
          entity.attributes.longitude != null,
      )
      .map((entity) => {
        const pubDate = new Date(entity.attributes.publication_date as string).getTime();
        const latitude = Number(entity.attributes.latitude);
        const longitude = Number(entity.attributes.longitude);

        const distanceToHome = calculateDistance(homeLat, homeLon, latitude, longitude);

        return {
          id: entity.entity_id,
          distance: distanceToHome,
          azimuth: calculateAzimuth(homeLat, homeLon, latitude, longitude),
          timestamp: pubDate,
          latitude,
          longitude,
        };
      })
      .filter((strike): strike is Strike => {
        const isWithinTime = strike.timestamp > oldestTimestamp;
        const hasValidDistance = !isNaN(strike.distance);
        if (!isWithinTime || !hasValidDistance) {
          return false;
        }

        return strike.distance <= this._getDetectionRadiusKm();
      })
      .sort((a, b) => b.timestamp - a.timestamp);
  }

  private _getStrikeTooltipContent(strike: Strike, distanceUnit: string): TemplateResult {
    const azimuth = typeof strike.azimuth === 'number' && !isNaN(strike.azimuth) ? strike.azimuth : 0;
    const direction = getDirection(this.hass, azimuth);
    const relativeTimeEl = html`<ha-relative-time
      .hass=${this.hass}
      .datetime=${new Date(strike.timestamp)}
    ></ha-relative-time>`;

    const distanceLabel = localize(this.hass, 'component.blc.card.tooltips.distance');
    const directionLabel = localize(this.hass, 'component.blc.card.tooltips.direction');
    const timeLabel = localize(this.hass, 'component.blc.card.tooltips.time');
    const distanceValue = formatNumber(this.hass, convertDistance(strike.distance, distanceUnit), 1, 1);
    const azimuthValue = formatNumber(this.hass, azimuth, 0, 0);

    return html`
      <strong>${distanceLabel}:</strong> ${distanceValue} ${distanceUnit}<br />
      <strong>${directionLabel}:</strong> ${azimuthValue}° ${direction}<br />
      <strong>${timeLabel}:</strong> ${relativeTimeEl}
    `;
  }

  private _handleShowTooltip(e: CustomEvent): void {
    const { event, strike } = e.detail;
    const content = this._getStrikeTooltipContent(strike, this._resolveDistanceUnit());
    this._tooltip = { ...this._tooltip, visible: true, content };
    this._moveTooltip(event);
  }

  private _handleMoveTooltip(e: CustomEvent): void {
    this._moveTooltip(e.detail.event);
  }

  private _moveTooltip(event: MouseEvent): void {
    if (!this._tooltip.visible) return;

    const cardRect = this.getBoundingClientRect();

    // Position relative to the card's top-left corner
    const x = event.clientX - cardRect.left;
    const y = event.clientY - cardRect.top;

    // Check if tooltip is near the right edge, if so, position it to the bottom left
    const tooltipGoesLeft = x > cardRect.width - 150; // 150px is a rough estimate of tooltip width
    const xOffset = tooltipGoesLeft ? -115 : 0;

    // Add a small offset to prevent the tooltip from flickering by being under the cursor
    this._tooltip = { ...this._tooltip, x: x + xOffset, y: y + 15 };
  }

  private _handleHideTooltip(): void {
    if (this._tooltip.visible) {
      this._tooltip = { ...this._tooltip, visible: false, content: nothing };
    }
  }

  // Fetch count entity history and use for history chart
  private async _fetchCountHistory(): Promise<Array<{ timestamp: number; value: number }>> {
    // Use Home Assistant REST API to fetch history for the count entity
    const entityId = this._config.counter_entity;
    const now = new Date();
    const start = new Date(now.getTime() - this._periodMs);
    const url = `history/period/${start.toISOString()}?filter_entity_id=${entityId}&minimal_response`;
    // The `minimal_response` parameter returns a different data structure, but `callApi`
    // transforms it back to the verbose format for us.
    const historyData = await this.hass.callApi<
      Array<Array<{ last_changed: string; state: string; [key: string]: unknown }>>
    >('GET', url);

    if (!Array.isArray(historyData) || !Array.isArray(historyData[0])) return [];
    return historyData[0]
      .map((entry) => ({
        timestamp: new Date(entry.last_changed).getTime(),
        value: Number(entry.state),
      }))
      .filter((entry) => !isNaN(entry.value));
  }

  private async _fetch90DayStrikeInfo(): Promise<void> {
    if (!this._config) {
      return;
    }
    const counterEntityId = this._config.counter_entity;

    if (!counterEntityId) {
      console.warn('[Blitzortung Card] Cannot fetch 90-day strike info: counter entity not configured.');
      return;
    }

    const now = new Date();
    this._last90DayFetchAt = now.getTime();
    const startTime = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000); // 90 days in milliseconds

    try {
      type StatisticsResponse = {
        [statistic_id: string]: Array<{
          start: number;
          end: number;
          mean?: number;
          min?: number;
          max?: number;
          last_reset?: number;
          state?: number;
          sum?: number;
        }>;
      };
      const statisticsData = await this.hass.callWS<StatisticsResponse>({
        type: 'recorder/statistics_during_period',
        start_time: startTime.toISOString(),
        end_time: now.toISOString(),
        statistic_ids: [counterEntityId],
        period: 'hour', // Aggregate data per hour
        types: ['max', 'state'], // Get max value for counter, and state for timestamp
      });

      let latestStrikeTime: Date | null = null;
      let maxStrikeTotal: number | null = null;

      if (statisticsData) {
        const counterData = statisticsData[counterEntityId] ?? [];

        let latestTs = 0;
        let lastNonZeroIdx = -1;

        // 1. Find the latest strike time by iterating backwards.
        for (let i = counterData.length - 1; i >= 0; i--) {
          const dp = counterData[i];
          const val = dp.max ?? dp.state;
          if (val !== undefined && !isNaN(val) && val > 0) {
            lastNonZeroIdx = i;
            latestTs = dp.start;
            break;
          }
        }

        if (lastNonZeroIdx !== -1) {
          latestStrikeTime = new Date(latestTs);

          // 2. Find the maximum strike total of the most recent storm.
          // We iterate backwards from the last activity until we find a zero or missing value.
          let stormMax = 0;
          for (let i = lastNonZeroIdx; i >= 0; i--) {
            const dp = counterData[i];
            const val = dp.max ?? dp.state;
            if (val === undefined || isNaN(val) || val === 0) {
              break; // End of the latest storm
            }
            if (val > stormMax) {
              stormMax = val;
            }
          }
          maxStrikeTotal = stormMax;
        }
      }
      this._lastStrikeInformation = { time: latestStrikeTime, total: maxStrikeTotal };
    } catch (err) {
      console.warn('[Blitzortung Card] Failed to update strike info', err);
      this._lastStrikeInformation = { time: null, total: null };
    }
  }

  private _handleEntityClick(e: Event): void {
    e.stopPropagation();
    const entityId = (e.currentTarget as SVGElement)?.dataset.entityId;
    if (entityId) {
      const event = new CustomEvent('hass-more-info', {
        bubbles: true,
        composed: true,
        detail: { entityId },
      });
      this.dispatchEvent(event);
    }
  }

  /**
   * What the compass shows. `azimuth` stays machine-formatted, because the compass parses it for
   * the pointer and the direction label (a German `12,5` would parse as 12); `azimuthText` is the
   * same value formatted for display.
   */
  private _getCompassDisplayData(strikesToShow: Strike[]): {
    azimuth: string;
    azimuthText: string;
    distance: string;
    distanceUnit: string;
    count: string;
  } {
    const distanceUnit = this._resolveDistanceUnit();

    // In edit mode with no real data, use the animated sample strikes to populate the compass.
    const useSampleData = this._editMode && strikesToShow === this._displayedSampleStrikes && strikesToShow.length > 0;

    if (useSampleData) {
      const newestSampleStrike = strikesToShow[0];
      const azimuth = Math.round(newestSampleStrike.azimuth);
      return {
        distance: formatNumber(this.hass, convertDistance(newestSampleStrike.distance, distanceUnit), 1, 1),
        azimuth: String(azimuth),
        azimuthText: formatNumber(this.hass, azimuth, 0, 0),
        count: formatNumber(this.hass, strikesToShow.length, 0, 0),
        distanceUnit,
      };
    }

    const notAvailable = localize(this.hass, 'component.blc.card.not_available');
    // A non-numeric state is shown as is, except the two HA reports for a missing value.
    const rawState = (entityId: string): string => {
      const state = this.hass.states[entityId]?.state;
      return state === 'unknown' || state === 'unavailable' ? notAvailable : (state ?? notAvailable);
    };

    const azimuth = rawState(this._config.azimuth_entity);
    return {
      // The compass has always shown the distance with one decimal; the entity's display
      // precision, where the user set one, takes over from that.
      distance:
        formatEntityNumber(this.hass, this._config.distance_entity, 1) ?? rawState(this._config.distance_entity),
      count: formatEntityNumber(this.hass, this._config.counter_entity) ?? rawState(this._config.counter_entity),
      azimuth,
      azimuthText: formatEntityNumber(this.hass, this._config.azimuth_entity) ?? azimuth,
      distanceUnit,
    };
  }

  updated(changedProperties: Map<string | number | symbol, unknown>): void {
    super.updated(changedProperties);

    if (!this._config || !this.hass) {
      return;
    }

    const configChanged = changedProperties.has('_config');
    const hassChanged = changedProperties.has('hass');

    // The observer covers every resize, but tiles that come or go can move the others to another
    // column without resizing the grid. Not on every update: aligning forces a layout.
    const content = this.shadowRoot?.querySelector('.card-content');
    const tileCount = content?.childElementCount ?? 0;
    if (configChanged || content !== this._alignedContent || tileCount !== this._alignedTileCount) {
      if (content && content !== this._alignedContent && typeof ResizeObserver !== 'undefined') {
        this._contentResizeObserver?.disconnect();
        this._contentResizeObserver = new ResizeObserver(this._alignSquareTiles);
        this._contentResizeObserver.observe(content);
      }
      this._alignedContent = content;
      this._alignedTileCount = tileCount;
      this._alignSquareTiles();
    }

    const isInitialLoad = this._cardJustConnected;
    this._cardJustConnected = false;

    // The 90-day statistics only show in the "no strikes" message, so they are queried when it
    // appears and, while it stays, on a config change or after a throttle interval.
    if (hassChanged || configChanged) {
      const justAppeared = !this._noStrikesShown;
      this._noStrikesShown = !this._hasContentToShow();
      const throttleElapsed = Date.now() - this._last90DayFetchAt >= STATS_REFRESH_INTERVAL_MS;
      if (this._noStrikesShown && (justAppeared || configChanged || throttleElapsed)) {
        this._fetch90DayStrikeInfo();
      }
    }

    // Fetch history on initial load, when the tile, its entity or its period changes, or when a
    // new strike is detected.
    const historyKey = this._isPlaced('history') ? `${this._config.counter_entity}|${this._periodMs}` : undefined;
    if (historyKey !== undefined) {
      const oldHass = changedProperties.get('hass') as HomeAssistant | undefined;
      const oldCount = oldHass?.states[this._config.counter_entity]?.state;
      const newCount = this.hass.states[this._config.counter_entity]?.state;

      if (isInitialLoad || historyKey !== this._historyKey) {
        this._refreshHistory();
      } else if (oldHass && oldCount !== newCount && this._historyFetchTimer === undefined) {
        // A new strike: refetch at most once per interval, trailing, so the last strike still shows.
        const wait = Math.max(0, this._lastHistoryFetchAt + HISTORY_REFRESH_INTERVAL_MS - Date.now());
        this._historyFetchTimer = window.setTimeout(() => {
          this._historyFetchTimer = undefined;
          this._refreshHistory();
        }, wait);
      }
    }
    this._historyKey = historyKey;
  }

  private _refreshHistory(): void {
    this._lastHistoryFetchAt = Date.now();
    const seq = ++this._historyRequestSeq;
    // Replies can arrive out of order; one older than the last applied must not overwrite it.
    const apply = (data: Array<{ timestamp: number; value: number }>) => {
      if (seq < this._historyAppliedSeq) return;
      this._historyAppliedSeq = seq;
      this._historyData = data;
    };
    this._fetchCountHistory()
      .then(apply)
      .catch((err) => {
        console.error('Error fetching history for chart:', err);
        apply([]); // Clear data on error to prevent rendering stale info
      });
  }

  protected render() {
    if (!this.hass || !this._config) {
      return html``;
    }

    const requiredEntities = ['distance_entity', 'counter_entity', 'azimuth_entity'] as const;
    const missingEntityDetails = requiredEntities
      .map((key) => ({
        key,
        entityId: this._config[key],
      }))
      .filter(({ entityId }) => !entityId || !this.hass.states[entityId]);

    if (missingEntityDetails.length > 0) {
      return html`
        <ha-card .header=${this._header()}>
          <div class="card-content error-message">
            ${localize(this.hass, 'component.blc.card.missing_entities_message')}:
            <ul>
              ${missingEntityDetails.map(
                ({ key, entityId }) =>
                  html`<li>
                    <strong>${localize(this.hass, `component.blc.editor.${key}`)}:</strong> ${
                      entityId || localize(this.hass, 'component.blc.card.not_configured')
                    }
                  </li>`,
              )}
            </ul>
          </div>
        </ha-card>
      `;
    }

    const strikesToShow = this._getStrikesToShow();

    const { azimuth, azimuthText, distance, distanceUnit, count } = this._getCompassDisplayData(strikesToShow);
    const isInEditMode = this._editMode;

    const isShowingSampleData = isInEditMode && strikesToShow.length > 0 && this._strikes.length === 0;

    const renderCompass = (cls: string) =>
      html`<blitzortung-compass
        class=${cls}
        .hass=${this.hass}
        .config=${this._config}
        .azimuth=${azimuth}
        .azimuthText=${azimuthText}
        .distance=${distance}
        .distanceUnit=${distanceUnit}
        .count=${count}
        .displayAngle=${this._compassAngle}
      ></blitzortung-compass>`;
    const renderRadar = (cls: string) =>
      html`<div class="radar-chart ${cls}">
        <blitzortung-radar-chart
          .hass=${this.hass}
          .config=${this._config}
          .strikes=${strikesToShow}
          .maxAgeMs=${this._periodMs}
          .distanceUnit=${distanceUnit}
        ></blitzortung-radar-chart>
      </div>`;
    const renderHistory = (cls: string) =>
      html`<div class="history-chart ${cls}">
        <blitzortung-history-chart
          .hass=${this.hass}
          .config=${this._config}
          .historyData=${this._historyData}
          .editMode=${this._editMode}
        ></blitzortung-history-chart>
      </div>`;
    // `map_height` goes through its own variable so the grid's CSS can decide whether it is the
    // map's height or, for a map spanning the tiles beside it, its minimum.
    const mapHeight = normalizeCssLength(this._config.map_height);
    const renderMap = (cls: string) =>
      html`<blitzortung-map
        class=${cls}
        .hass=${this.hass}
        .config=${this._config}
        .strikes=${strikesToShow}
        .homeCoords=${this._getHomeCoordinates()}
        style=${mapHeight ? styleMap({ '--blc-map-height': mapHeight }) : ''}
      ></blitzortung-map>`;

    const renderLayoutItem = (item: LayoutItem) => {
      const cls = `layout-item ${item.width}${item.span > 1 ? ` span-${item.span}` : ''}`;
      switch (item.component) {
        case 'compass':
          return renderCompass(cls);
        case 'radar':
          return renderRadar(cls);
        case 'history':
          return renderHistory(cls);
        case 'map':
          return renderMap(cls);
      }
    };

    return html`
      <div>
        ${
          this._demoHelpVisible
            ? html` <div class="demo-help-text">${localize(this.hass, 'component.blc.card.demo_data_tooltip')}</div> `
            : ''
        }
        <ha-card .header=${this._header()}>
          ${
            isShowingSampleData
              ? html`
                  <a
                    class="demo-badge"
                    role="button"
                    tabindex="0"
                    aria-expanded=${this._demoHelpVisible ? 'true' : 'false'}
                    @click=${this._toggleDemoHelp}
                    @keydown=${activateOnKey(this._toggleDemoHelp.bind(this))}
                  >
                    ${localize(this.hass, 'component.blc.card.demo_data')}
                  </a>
                `
              : ''
          }
          <div
            class="card-content"
            @show-tooltip=${this._handleShowTooltip}
            @move-tooltip=${this._handleMoveTooltip}
            @hide-tooltip=${this._handleHideTooltip}
          >
            ${
              this._hasContentToShow()
                ? // Keyed: tiles come and go (history appears once its data loads), and Lit's default
                  // reuse by position would tear down and rebuild every tile after it - the map too.
                  repeat(this._layoutItems(), (item) => item.component, renderLayoutItem)
                : html`
                    <div class="no-strikes-message">
                      <p>${localize(this.hass, 'component.blc.card.no_strikes_message')}</p>
                      ${this._renderLastStrikeInfo()}
                    </div>
                  `
            }
          </div>
          <div
            class="custom-tooltip ${this._tooltip.visible ? 'visible' : ''}"
            style=${styleMap({ transform: `translate(${this._tooltip.x}px, ${this._tooltip.y}px)` })}
          >
            ${this._tooltip.content}
          </div>
        </ha-card>
      </div>
    `;
  }

  /**
   * The card's header. A blank title (`title: " "`) hides it: `ha-card` still draws an empty header
   * for a whitespace string, whose padding sat as a band above the first tile (issue #120).
   */
  private _header(): string | undefined {
    const { title, location_zone_entity: zoneEntityId } = this._config;
    if (title !== undefined && title !== null && title !== '') {
      return title.trim() ? title : undefined;
    }
    const defaultTitle = localize(this.hass, 'component.blc.card.default_title');
    // If a zone is selected and no custom title is set, append the zone's name.
    if (zoneEntityId && this.hass.states[zoneEntityId]) {
      return `${defaultTitle} (${entityDisplayName(this.hass, zoneEntityId)})`;
    }
    return defaultTitle;
  }

  private _renderLastStrikeInfo(): TemplateResult | undefined {
    const counterEntity = this.hass.states[this._config.counter_entity];
    if (!counterEntity || !this._lastStrikeInformation.time || this._lastStrikeInformation.total === null) {
      return undefined;
    }

    const relativeTimeEl = html`
      <ha-relative-time .hass=${this.hass} .datetime=${this._lastStrikeInformation.time}></ha-relative-time>
    `;

    const lastStrikeLocalizedTemplate = localize(this.hass, 'component.blc.card.last_strike_time', {
      time: '%%TIME%%',
    });
    const [lastStrikeBefore, lastStrikeAfter] = lastStrikeLocalizedTemplate.split('%%TIME%%');

    const totalStrikesLocalizedTemplate = localize(this.hass, 'component.blc.card.last_strike_total', {
      count: '%%COUNT%%',
    });
    const [totalStrikesBefore, totalStrikesAfter] = totalStrikesLocalizedTemplate.split('%%COUNT%%');

    const linkStyles = {
      color: this._config.font_color ?? 'var(--primary-color)',
    };
    const link = html`<a
      class="clickable-entity"
      style=${styleMap(linkStyles)}
      data-entity-id="${this._config.counter_entity}"
      role="button"
      tabindex="0"
      @click=${this._handleEntityClick}
      @keydown=${activateOnKey(this._handleEntityClick.bind(this))}
      >${relativeTimeEl}</a
    >`;

    return html`
      <p>
        ${lastStrikeBefore}${link}${lastStrikeAfter ?? ''}<br />
        ${totalStrikesBefore}${formatNumber(this.hass, this._lastStrikeInformation.total, 0, 0)}${
          totalStrikesAfter ?? ''
        }
      </p>
    `;
  }

  public getCardSize(): number {
    // 1 unit = 50px.
    // Header: 1 unit
    // Compass/Radar (220px): ~4 units
    // History Chart (115px): 2 units
    // Map (300px): 6 units
    //
    // When there's nothing to show, `render()` collapses to the short "no strikes" message
    // instead of the full layout - reflect that here too, or a Sections dashboard reserves a
    // fixed grid area sized for the full layout and leaves most of it empty (issue #105).
    if (!this._hasContentToShow()) {
      return 2; // Header + message
    }
    // Masonry, the only dashboard that asks, puts cards in columns too narrow for most of the
    // grid, so this sizes the stack it collapses to there - except compass and radar, which stay
    // side by side at any width when both are half width.
    const items = this._layoutItems();
    const half = (c: string) => items.some((i) => i.component === c && i.width === 'half');
    const sizes = { compass: 4, radar: 4, history: 2, map: 6 };
    let size = items.reduce((total, item) => total + sizes[item.component], 1);
    if (half('compass') && half('radar')) {
      size -= 4;
    }
    return size;
  }

  /**
   * Advertises the card's footprint in a Sections dashboard. Without this HA falls back to a
   * generic default and the card can be squeezed below the width the map and compass need.
   *
   * Full width and auto height rather than a computed row count: the card's actual rendered
   * height varies a lot with its data (the full compass/radar/history/map layout versus the
   * short "no strikes" message, see `_hasContentToShow`), and a fixed row count sized for the
   * full layout left a large empty gap in the section whenever the shorter message was shown
   * instead (issue #105). `min_rows` just keeps the collapsed message from looking cramped.
   */
  public getGridOptions(): { columns: 'full'; rows: 'auto'; min_rows: number } {
    return {
      columns: 'full',
      rows: 'auto',
      min_rows: 3,
    };
  }

  // Provides a default configuration for the card in the UI editor
  static styles = cardStyles;
  static getStubConfig(): Record<string, unknown> {
    return {
      type: 'custom:blitzortung-lightning-card',
      distance_entity: 'sensor.blitzortung_lightning_distance',
      counter_entity: 'sensor.blitzortung_lightning_counter',
      azimuth_entity: 'sensor.blitzortung_lightning_azimuth',
      lightning_detection_radius: 100,
      period: '1h',
      grid_color: 'var(--primary-text-color)',
      strike_color: 'var(--error-color)',
    };
  }
}

customElements.define('blitzortung-lightning-card', BlitzortungLightningCard);

// This is a community convention for custom cards to make them discoverable.
// It's not strictly necessary with modern Home Assistant, but it helps with
// compatibility and discoverability in some cases.
const windowWithCards = window as WindowWithCards;
windowWithCards.customCards = windowWithCards.customCards || [];
windowWithCards.customCards.push({
  type: 'blitzortung-lightning-card',
  name: 'Blitzortung Lightning Card',
  description: 'A custom card to display lightning strike data from the Blitzortung integration.',
  documentationURL: 'https://github.com/timmaurice/lovelace-blitzortung-lightning-card',
  // preview: true, // Add this to help HA discover the preview
  getEntitySuggestion: (hass: HomeAssistant, entityId: string) => {
    if (entityId.startsWith('sensor.blitzortung_')) {
      const sensors = Object.keys(hass.states);
      const distance_entity =
        sensors.find((s) => s.endsWith('lightning_distance')) || 'sensor.blitzortung_lightning_distance';
      const counter_entity =
        sensors.find((s) => s.endsWith('lightning_counter')) || 'sensor.blitzortung_lightning_counter';
      const azimuth_entity =
        sensors.find((s) => s.endsWith('lightning_azimuth')) || 'sensor.blitzortung_lightning_azimuth';

      return {
        config: {
          type: 'custom:blitzortung-lightning-card',
          distance_entity,
          counter_entity,
          azimuth_entity,
          lightning_detection_radius: 100,
        },
      };
    }
    return null;
  },
});
