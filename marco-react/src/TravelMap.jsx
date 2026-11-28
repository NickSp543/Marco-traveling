import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import 'leaflet/dist/leaflet.css';
import 'leaflet.markercluster/dist/MarkerCluster.css';
import 'leaflet.markercluster/dist/MarkerCluster.Default.css';
import { sanitizeText } from './sanitize';

const NOMINATIM  = 'https://nominatim.openstreetmap.org/search';
// Basemap tiles. CARTO now requires an API key, so use Mapbox when a token is
// configured (VITE_MAPBOX_TOKEN in marco-react/.env), else keyless OpenStreetMap.
const MAPBOX_TOKEN = import.meta.env.VITE_MAPBOX_TOKEN || '';
const mapboxTiles = (style) => ({
  url: `https://api.mapbox.com/styles/v1/mapbox/${style}/tiles/512/{z}/{x}/{y}{r}?access_token=${MAPBOX_TOKEN}`,
  options: {
    tileSize: 512, zoomOffset: -1, maxZoom: 19, crossOrigin: true,
    attribution: '© <a href="https://www.mapbox.com/about/maps/">Mapbox</a> © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  },
});
const OSM_TILES = {
  url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
  options: { maxZoom: 19, crossOrigin: true, attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' },
};
const TILE_LIGHT = MAPBOX_TOKEN ? mapboxTiles('light-v11') : OSM_TILES;
const TILE_DARK  = MAPBOX_TOKEN ? mapboxTiles('dark-v11')  : OSM_TILES;
const makeTileLayer = (L, isDark) => {
  const t = isDark ? TILE_DARK : TILE_LIGHT;
  return L.tileLayer(t.url, t.options);
};

const GEO_CACHE_KEY = 'marco_geo_cache_v1';
// Negative cache in memory only — retried fresh each page load
const geoMissCache = new Set();

function getGeoCache() {
  try { return JSON.parse(sessionStorage.getItem(GEO_CACHE_KEY) || '{}'); } catch { return {}; }
}
function setGeoCache(cache) {
  try { sessionStorage.setItem(GEO_CACHE_KEY, JSON.stringify(cache)); } catch {}
}

const TYPE_COLORS = {
  flight: '#0d6e87', hotel: '#a9712f', checkin: '#a9712f', checkout: '#a9712f',
  meal: '#b04a30', event: '#7a4fb0', activity: '#2c7a55',
  free: '#2c7a55', destination: '#0d6e87', airport: '#0d6e87',
};

const sleep = ms => new Promise(r => setTimeout(r, ms));
function asArray(v) { return Array.isArray(v) ? v : []; }

const CITY_COORDS = {
  'new york': { lat: 40.7128, lng: -74.0060 }, tokyo: { lat: 35.6762, lng: 139.6503 },
  paris: { lat: 48.8566, lng: 2.3522 },        london: { lat: 51.5074, lng: -0.1278 },
  berlin: { lat: 52.5200, lng: 13.4050 },      barcelona: { lat: 41.3874, lng: 2.1686 },
  rome: { lat: 41.9028, lng: 12.4964 },        amsterdam: { lat: 52.3676, lng: 4.9041 },
  prague: { lat: 50.0755, lng: 14.4378 },      vienna: { lat: 48.2082, lng: 16.3738 },
  dubai: { lat: 25.2048, lng: 55.2708 },       singapore: { lat: 1.3521, lng: 103.8198 },
  bangkok: { lat: 13.7563, lng: 100.5018 },    sydney: { lat: -33.8688, lng: 151.2093 },
};

function makeStopId(dayNum, idx) { return `d${String(dayNum)}_i${idx}`; }

function validCoord(lat, lng) {
  return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
}

function coordsFrom(value) {
  if (!value) return null;
  if (Array.isArray(value) && value.length >= 2) {
    const lat = Number(value[0]), lng = Number(value[1]);
    return validCoord(lat, lng) ? { lat, lng } : null;
  }
  if (typeof value !== 'object') return null;
  const lat = Number(value.lat ?? value.latitude);
  const lng = Number(value.lng ?? value.lon ?? value.longitude);
  if (validCoord(lat, lng)) return { lat, lng };
  return coordsFrom(value.coordinates) || coordsFrom(value.geo)
    || coordsFrom(value.location) || coordsFrom(value.place);
}

const ACTIVITY_PREFIX_RE = /^(visit|explore|discover|tour\s+of|tour|see\s+the|see|attend|try|check\s+out|head\s+to|go\s+to|walk\s+to|walk\s+through|stroll\s+through|stroll\s+along|hike\s+to|hike|take\s+a|enjoy|experience|browse|shop\s+at|shop\s+in|dine\s+at|eat\s+at|lunch\s+at|dinner\s+at|breakfast\s+at|stop\s+at|stop\s+by|catch\s+a|watch\s+the|watch\s+a)\s+/i;

function cleanPlaceName(title) {
  return title
    .replace(/^Check (in|out)\s*[—–-]\s*/i, '')
    .replace(/^(breakfast|lunch|dinner|brunch|meal)\s*[—–-]\s*/i, '')
    .replace(/^Day\s+\d+\s*[—–-]\s*/i, '')
    .replace(/^(morning|afternoon|evening|night)\s*:\s*/i, '')
    .replace(ACTIVITY_PREFIX_RE, '')
    .replace(/^the\s+/i, '')
    .replace(/\s*\((fallback|placeholder|optional|tbd|tba)\)\.?\s*$/i, '')
    .replace(/\.$/, '')
    .trim();
}

function placeNameFrom(item = {}) {
  return cleanPlaceName(item.place || item.name || item.title || item.location_name || '');
}

const SKIP_RE = /^(local events?|entry|optional|tbd|tba|free time|breakfast|lunch|dinner|brunch|meal|supper)\b/i;

// Module-level: rate-limit applies across all geocoding in this page session
let lastGeoRequestTime = 0;

async function geocodeSerial(q, hintCoords = null) {
  if (geoMissCache.has(q)) return null;
  const cache = getGeoCache();
  if (cache[q] && typeof cache[q] === 'object') return cache[q];

  const gap = 1100 - (Date.now() - lastGeoRequestTime);
  if (gap > 0) await sleep(gap);
  lastGeoRequestTime = Date.now();

  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    // When we know the city center, add a viewbox (±0.75°) to bias results
    let url = `${NOMINATIM}?q=${encodeURIComponent(q)}&format=json&limit=1&accept-language=en`;
    if (hintCoords) {
      const d = 0.75;
      url += `&viewbox=${hintCoords.lng - d},${hintCoords.lat - d},${hintCoords.lng + d},${hintCoords.lat + d}&bounded=1`;
    }
    const r = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'Marco-Travel-Planner/1.0', 'Referer': window.location.origin } });
    clearTimeout(timer);
    const d = await r.json();
    if (d?.length) {
      const result = { lat: parseFloat(d[0].lat), lng: parseFloat(d[0].lon) };
      setGeoCache({ ...getGeoCache(), [q]: result });
      return result;
    }
  } catch { /* timeout / network error */ }

  geoMissCache.add(q);
  return null;
}

async function geocodeWithFallback(name, city, hintCoords = null) {
  // Never fall back to naked name — would return any-city results globally.
  // When we have the city center coords, pass viewbox to Nominatim so results
  // are bounded to the destination area (prevents wrong-city matches).
  return geocodeSerial(`${name}, ${city}`, hintCoords);
}

// ── Brief place descriptions (Wikipedia REST summary, cached) ───────────────
const WIKI_CACHE_KEY = 'marco_wiki_cache_v1';
function getWikiCache() {
  try { return JSON.parse(sessionStorage.getItem(WIKI_CACHE_KEY) || '{}'); } catch { return {}; }
}
function setWikiCache(c) {
  try { sessionStorage.setItem(WIKI_CACHE_KEY, JSON.stringify(c)); } catch {}
}
// Loosen a plan title into a good Wikipedia search query: drop parentheticals,
// the second half of "A & B", and trailing tour-ish words that aren't part of a
// real place name ("... Day Trip", "... Walk", "... Tour", "... Entry").
function cleanForSearch(title) {
  return String(title || '')
    .replace(/\([^)]*\)/g, '')
    .replace(/\s*&.*$/, '')
    .replace(/\s+(day\s+trip|walk|tour|entry|masterclass|experience)\s*$/i, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

// Returns { extract, title } for the best-matching article, or null.
// Uses the MediaWiki search generator (fuzzy) so names like "Tsukiji Outer
// Market" or "Mount Fuji Day Trip" still resolve, disambiguated by city.
async function fetchSummary(title, city = '') {
  const base = cleanForSearch(title);
  if (!base) return null;
  const key = `${base}|${city}`.toLowerCase();
  const cache = getWikiCache();
  if (key in cache) return cache[key];          // cached hit OR cached miss (null)

  const q = [base, city].filter(Boolean).join(' ');
  let result = null;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6000);
    const url = 'https://en.wikipedia.org/w/api.php?action=query&format=json&origin=*'
      + '&redirects=1&generator=search&gsrlimit=1'
      + `&gsrsearch=${encodeURIComponent(q)}`
      + '&prop=extracts&exintro=1&explaintext=1&exchars=420';
    const r = await fetch(url, { signal: ctrl.signal });
    clearTimeout(timer);
    if (r.ok) {
      const d = await r.json();
      const pages = d && d.query && d.query.pages;
      if (pages) {
        const best = Object.values(pages).sort((a, b) => (a.index || 0) - (b.index || 0))[0];
        if (best && best.extract) result = { extract: best.extract, title: best.title || base };
      }
    }
  } catch { /* network / timeout / abort */ }
  cache[key] = result;
  setWikiCache(cache);
  return result;
}

function markerHtml(label, color, active) {
  const s = active ? 34 : 26, fs = active ? 12 : 10;
  const glow = active ? `, 0 0 0 5px ${color}44` : '';
  return `<div style="width:${s}px;height:${s}px;border-radius:50%;background:${color};` +
    `display:flex;align-items:center;justify-content:center;color:#fff;` +
    `font:700 ${fs}px system-ui,sans-serif;border:2.5px solid #fff;` +
    `box-shadow:0 3px 10px rgba(0,0,0,.4)${glow};transition:all 0.15s;">${label}</div>`;
}

export default function TravelMap({
  itinerary = [], coords, destinationCity, hotels = [], activities = [],
  panel = 'overview', activeDay = 1,
  isDark = false,
  hoverStop = null, selectedStop = null,
  onHoverStop, onSelectStop,
  transitLegs = [],
  tourControlRef = null,
  onPlayingChange = null,
  onMappedStops = null,
}) {
  const containerRef  = useRef(null);
  const mapRef        = useRef(null);
  const tileRef       = useRef(null);
  const layerRef      = useRef(null); // markerClusterGroup
  const lineLayerRef  = useRef(null); // separate layer for route polylines
  const leafletRef    = useRef(null); // stable L reference — avoids async import() in render effects
  const isDarkRef     = useRef(isDark);
  const tourTimerRef  = useRef(null);
  const userPannedRef = useRef(false);
  const latestRef     = useRef({});

  const [stops, setStops]           = useState([]);
  const [unmappedStops, setUnmappedStops] = useState([]);
  const [selfCoords, setSelfCoords] = useState(null);
  const [geocodingProgress, setGeocodingProgress] = useState({ done: 0, total: 0 });
  const [playing, setPlaying]       = useState(false);
  const [expanded, setExpanded]     = useState(false);
  const [mapReady, setMapReady]     = useState(false); // true once Leaflet is initialized
  const [info, setInfo]             = useState(null);  // selected-stop info card

  const destinationKey = String(destinationCity || '').trim().toLowerCase();
  const propCoords     = useMemo(() => coordsFrom(coords), [coords]);
  const itineraryList  = useMemo(() => asArray(itinerary), [itinerary]);
  const hotelList      = useMemo(() => asArray(hotels), [hotels]);
  const activityList   = useMemo(() => asArray(activities), [activities]);
  const activeCoords   = propCoords || CITY_COORDS[destinationKey] || selfCoords;

  useEffect(() => { isDarkRef.current = isDark; }, [isDark]);

  // Keep latestRef current before any effect reads it
  useLayoutEffect(() => {
    latestRef.current = { stops, panel, activeDay, isDark, hoverStop, selectedStop, onHoverStop, onSelectStop, transitLegs };
  });

  // Geocode destination city when no other coord source
  useEffect(() => {
    if (coords || CITY_COORDS[destinationKey] || !destinationCity) return;
    let cancelled = false;
    geocodeSerial(destinationCity).then(c => { if (c && !cancelled) setSelfCoords(c); });
    return () => { cancelled = true; };
  }, [coords, destinationCity, destinationKey]);

  // ── Build + geocode stops ────────────────────────────────────────────────
  useEffect(() => {
    if (!activeCoords) return;
    let cancelled = false;

    const run = async () => {
      const result = [], unmapped = [], seen = new Set();
      let order = 1;

      const addStop = (stop) => {
        if (!validCoord(stop.lat, stop.lng)) return false;
        // Itinerary stops (stopId "d<day>_i<idx>") are unique per day+slot — a
        // restaurant or place can legitimately recur on different days, so dedup
        // those by stopId, NOT by name, or the recurring row loses its pin and a
        // click can't pan to it. Overview-only hotel/activity stops still dedup
        // by name+location to avoid clutter.
        const key = String(stop.stopId).startsWith('d')
          ? stop.stopId
          : `${String(stop.name).toLowerCase()}|${Number(stop.lat).toFixed(4)}|${Number(stop.lng).toFixed(4)}`;
        if (seen.has(key)) return false;
        seen.add(key);
        result.push({ ...stop, order: order++ });
        return true;
      };

      // Collect all candidate tasks
      const tasks = [];
      for (let di = 0; di < itineraryList.length; di++) {
        const day = itineraryList[di];
        const items = asArray(day.items);
        for (let ii = 0; ii < items.length; ii++) {
          const item = items[ii];
          if (item.type === 'free' || item.type === 'flight') continue;
          const name = placeNameFrom(item);
          if (!name || SKIP_RE.test(name)) continue;
          tasks.push({ kind: 'itinerary', day, item, ii, name });
        }
      }
      // Only fall back to the flat hotel/activity lists when there is no
      // day-by-day itinerary; otherwise the itinerary is the source of truth and
      // these would just duplicate its stops (cluttering the map).
      if (itineraryList.length === 0) {
        for (let i = 0; i < hotelList.length; i++) {
          const h = hotelList[i], name = placeNameFrom(h);
          if (name) tasks.push({ kind: 'hotel', h, i, name });
        }
        for (let i = 0; i < activityList.length; i++) {
          const a = activityList[i], name = placeNameFrom(a);
          if (name) tasks.push({ kind: 'activity', a, i, name });
        }
      }

      // ── Phase 1: Add all items that already have coordinates (instant) ──
      for (const task of tasks) {
        const geo = task.kind === 'itinerary' ? coordsFrom(task.item)
          : task.kind === 'hotel' ? coordsFrom(task.h) : coordsFrom(task.a);
        if (!geo) continue;
        if (task.kind === 'itinerary') {
          addStop({
            stopId: makeStopId(task.day.day, task.ii), dayNum: task.day.day, itemIdx: task.ii,
            type: task.item.type, name: task.name,
            detail: [task.item.time, task.item.detail || task.item.transit].filter(Boolean).join(' · '),
            description: task.item.description || '',
            lat: geo.lat, lng: geo.lng,
          });
        } else if (task.kind === 'hotel') {
          addStop({ stopId: `hotel_${task.i}`, dayNum: 1, itemIdx: task.i, type: 'hotel',
            name: task.name, detail: task.h.area || task.h.address || '', lat: geo.lat, lng: geo.lng });
        } else {
          addStop({ stopId: `act_${task.i}`, dayNum: 1, itemIdx: task.i + hotelList.length,
            type: task.a.type || 'activity', name: task.name,
            detail: task.a.category || task.a.detail || '', lat: geo.lat, lng: geo.lng });
        }
      }
      if (result.length > 0 && !cancelled) setStops([...result]);

      // ── Phase 2: Geocode the remaining items serially ───────────────────
      const needsGeo = tasks.filter(t =>
        !(t.kind === 'itinerary' ? coordsFrom(t.item) : t.kind === 'hotel' ? coordsFrom(t.h) : coordsFrom(t.a))
      );
      setGeocodingProgress({ done: 0, total: needsGeo.length });

      for (let ti = 0; ti < needsGeo.length; ti++) {
        if (cancelled) break;
        const task = needsGeo[ti];
        let geo = null;

        if (task.kind === 'itinerary') {
          geo = await geocodeWithFallback(task.name, destinationCity, activeCoords);
          if (cancelled) break;
          if (geo) {
            if (addStop({
              stopId: makeStopId(task.day.day, task.ii), dayNum: task.day.day, itemIdx: task.ii,
              type: task.item.type, name: task.name,
              detail: [task.item.time, task.item.detail || task.item.transit].filter(Boolean).join(' · '),
              description: task.item.description || '',
              lat: geo.lat, lng: geo.lng,
            })) setStops([...result]);
          } else {
            unmapped.push({ name: task.name, day: task.day.day });
          }
        } else if (task.kind === 'hotel') {
          geo = await geocodeSerial(`${task.name}, ${destinationCity}`, activeCoords);
          if (cancelled) break;
          if (geo) {
            if (addStop({ stopId: `hotel_${task.i}`, dayNum: 1, itemIdx: task.i, type: 'hotel',
                name: task.name, detail: task.h.area || task.h.address || '', lat: geo.lat, lng: geo.lng }))
              setStops([...result]);
          } else {
            unmapped.push({ name: task.name, day: 1 });
          }
        } else {
          geo = await geocodeSerial(`${task.name}, ${destinationCity}`, activeCoords);
          if (cancelled) break;
          if (geo) {
            if (addStop({ stopId: `act_${task.i}`, dayNum: 1, itemIdx: task.i + hotelList.length,
                type: task.a.type || 'activity', name: task.name,
                detail: task.a.category || task.a.detail || '', lat: geo.lat, lng: geo.lng }))
              setStops([...result]);
          } else {
            unmapped.push({ name: task.name, day: 1 });
          }
        }

        setGeocodingProgress({ done: ti + 1, total: needsGeo.length });
      }

      // Commit final state (also covers "cancelled mid-run" — keeps partial results)
      setStops([...result]);
      setUnmappedStops(unmapped);
    };

    run();
    return () => { cancelled = true; };
  }, [itineraryList, hotelList, activityList, activeCoords, destinationCity]);

  // ── Init Leaflet map ─────────────────────────────────────────────────────
  useEffect(() => {
    if (!activeCoords || !containerRef.current || mapRef.current) return;
    import('leaflet').then(({ default: L }) => {
      if (!containerRef.current) return; // unmounted while loading
      const map = L.map(containerRef.current, {
        center: [activeCoords.lat, activeCoords.lng], zoom: 13,
        zoomControl: false, attributionControl: false,
        scrollWheelZoom: true, wheelPxPerZoomLevel: 120, wheelDebounceTime: 30,
        zoomSnap: 0.25, zoomDelta: 0.5,
        zoomAnimation: true, fadeAnimation: true,
        inertia: true, inertiaDeceleration: 2500,
        worldCopyJump: true, doubleClickZoom: true,
      });
      tileRef.current = makeTileLayer(L, isDarkRef.current).addTo(map);
      L.control.zoom({ position: 'bottomright' }).addTo(map);

      // Route polylines layer (under markers)
      lineLayerRef.current = L.layerGroup().addTo(map);

      // Marker cluster group (above polylines)
      import('leaflet.markercluster').then(() => {
        if (!mapRef.current) return;
        layerRef.current = L.markerClusterGroup({
          maxClusterRadius: 45,
          showCoverageOnHover: false,
          spiderfyOnMaxZoom: true,
          spiderfyDistanceMultiplier: 1.6,
          animate: true,
          iconCreateFunction: (cluster) => {
            const count = cluster.getChildCount();
            const size  = count < 10 ? 30 : count < 50 ? 34 : 38;
            const fs    = count < 10 ? 11 : 13;
            const bg    = isDarkRef.current ? '#42c0e6' : '#0d6e87';
            return L.divIcon({
              className: '',
              html: `<div style="width:${size}px;height:${size}px;border-radius:50%;background:${bg};display:flex;align-items:center;justify-content:center;color:#fff;font:700 ${fs}px system-ui,sans-serif;border:2.5px solid #fff;box-shadow:0 3px 10px rgba(0,0,0,.35);">${count}</div>`,
              iconSize:   [size, size],
              iconAnchor: [size / 2, size / 2],
            });
          },
        }).addTo(map);
        setMapReady(true);
      });

      map.on('zoomend dragend', () => { userPannedRef.current = true; });
      mapRef.current = map;
      leafletRef.current = L;
    });
    return () => {
      if (mapRef.current) {
        mapRef.current.remove();
        mapRef.current = null; tileRef.current = null;
        layerRef.current = null; lineLayerRef.current = null;
        leafletRef.current = null; setMapReady(false);
      }
    };
  }, [activeCoords]);

  // Swap basemap on theme change
  useEffect(() => {
    const L = leafletRef.current;
    if (!L || !mapRef.current) return;
    if (tileRef.current) mapRef.current.removeLayer(tileRef.current);
    tileRef.current = makeTileLayer(L, isDark).addTo(mapRef.current);
  }, [isDark]);

  // Invalidate size after expand/collapse
  useEffect(() => {
    if (!mapRef.current) return;
    requestAnimationFrame(() => mapRef.current?.invalidateSize());
  }, [expanded]);

  // ── Fit + visible stops helpers ──────────────────────────────────────────
  const fitToVisible = useCallback((L, visibleStops, isDayPanel, animate = true) => {
    if (!mapRef.current || visibleStops.length === 0) return;
    try {
      const bounds = L.latLngBounds(visibleStops.map(s => [s.lat, s.lng]));
      if (animate) {
        mapRef.current.flyToBounds(bounds, { padding: [55, 55], maxZoom: isDayPanel ? 14 : 12, duration: 0.6 });
      } else {
        mapRef.current.fitBounds(bounds, { padding: [55, 55], maxZoom: isDayPanel ? 14 : 12 });
      }
    } catch { /* invalid bounds */ }
  }, []);

  const getVisibleStops = useCallback((allStops, curPanel, curDay) => {
    if (curPanel === 'days') return allStops.filter(s => String(s.dayNum) === String(curDay));
    return [...allStops].sort((a, b) => a.dayNum - b.dayNum || a.itemIdx - b.itemIdx);
  }, []);

  // ── Core marker renderer (synchronous — uses leafletRef) ─────────────────
  const renderMarkers = useCallback((allStops, curPanel, curDay, dark, hover, selected, onHover, onSelect, noFit, txLegs) => {
    const L = leafletRef.current;
    if (!L || !mapRef.current || !layerRef.current) return;
    layerRef.current.clearLayers();
    lineLayerRef.current?.clearLayers();

    const isDayPanel   = curPanel === 'days';
    const visibleStops = getVisibleStops(allStops, curPanel, curDay);
    const accentColor  = dark ? '#42c0e6' : '#0d6e87';

    visibleStops.forEach((stop, idx) => {
      const label  = isDayPanel ? String(idx + 1) : String(stop.dayNum);
      const color  = TYPE_COLORS[stop.type] || '#2c7a55';
      const active = hover === stop.stopId || selected === stop.stopId;

      const icon = L.divIcon({
        className: '',
        html: markerHtml(label, color, active),
        iconSize:   [active ? 34 : 26, active ? 34 : 26],
        iconAnchor: [(active ? 34 : 26) / 2, (active ? 34 : 26) / 2],
        popupAnchor: [0, -(active ? 34 : 26) / 2 - 4],
      });

      const marker = L.marker([stop.lat, stop.lng], { icon, zIndexOffset: active ? 1000 : 0 });
      marker.bindPopup(
        `<div class="mp-inner"><div class="mp-name">${sanitizeText(stop.name)}</div>` +
        (stop.detail ? `<div class="mp-detail">${sanitizeText(stop.detail)}</div>` : '') +
        '</div>',
        { className: 'marco-popup' }
      );
      // Hover shows tooltip only when nothing is selected (avoids duplicate popups)
      marker.on('mouseover', () => { onHover?.(stop.stopId); if (!selected) marker.openPopup(); });
      marker.on('mouseout',  () => { onHover?.(null); if (!selected) marker.closePopup(); });
      marker.on('click', () => {
        onSelect?.(stop.stopId);
        mapRef.current?.panTo([stop.lat, stop.lng], { animate: true, duration: 0.5 });
        marker.openPopup();
      });
      marker.addTo(layerRef.current);
      if (selected === stop.stopId) setTimeout(() => { if (mapRef.current) marker.openPopup(); }, 50);
    });

    // Day route line (in dedicated line layer, below cluster markers)
    const lineLayer = lineLayerRef.current;
    if (isDayPanel && visibleStops.length >= 2) {
      L.polyline(visibleStops.map(s => [s.lat, s.lng]), {
        color: accentColor, weight: 2.5, opacity: 0.65, dashArray: '1 8', lineCap: 'round',
      }).addTo(lineLayer);

      asArray(txLegs).forEach(leg => {
        const fromC = coordsFrom(leg.fromCoords), toC = coordsFrom(leg.toCoords);
        if (!fromC || !toC) return;
        const line = L.polyline([[fromC.lat, fromC.lng], [toC.lat, toC.lng]], {
          color: accentColor, weight: 2, opacity: 0.45, dashArray: '4 6',
        });
        if (leg.travelTime || leg.directionsUrl) {
          line.bindPopup(
            `<div class="mp-inner">` +
            (leg.travelTime ? `<div class="mp-name">${sanitizeText(leg.travelTime)}</div>` : '') +
            (leg.directionsUrl && /^https:\/\//i.test(leg.directionsUrl) ? `<div class="mp-detail"><a href="${sanitizeText(leg.directionsUrl)}" target="_blank" rel="noopener noreferrer">Directions ↗</a></div>` : '') +
            '</div>', { className: 'marco-popup' }
          );
        }
        line.on('mouseover', () => line.setStyle({ weight: 4, opacity: 0.9 }));
        line.on('mouseout',  () => line.setStyle({ weight: 2, opacity: 0.45 }));
        line.addTo(lineLayer);
      });
    }

    // Overview route line across all days
    if (!isDayPanel && visibleStops.length >= 2) {
      L.polyline(visibleStops.map(s => [s.lat, s.lng]), {
        color: accentColor, weight: 2, opacity: 0.4, dashArray: '2 9', lineCap: 'round',
      }).addTo(lineLayer);
    }

    if (!noFit && !userPannedRef.current && visibleStops.length > 0) {
      fitToVisible(L, visibleStops, isDayPanel, true);
    }

    requestAnimationFrame(() => mapRef.current?.invalidateSize());
  }, [getVisibleStops, fitToVisible]);

  // Bug fix B: reset pan guard ONLY on navigation changes, NOT on incremental stops
  useEffect(() => {
    userPannedRef.current = false;
  }, [panel, activeDay]);

  // Full re-render when stops/panel/day/theme change OR map becomes ready (Bug fix A)
  useEffect(() => {
    if (!mapReady || !mapRef.current || !layerRef.current) return;
    const { stops: s, panel: p, activeDay: d, isDark: dk, hoverStop: h, selectedStop: sel, onHoverStop: onH, onSelectStop: onSel, transitLegs: tl } = latestRef.current;
    if (!s.length) return;
    renderMarkers(s, p, d, dk, h, sel, onH, onSel, false, tl);
    // Honor a pending selection once its pin finishes geocoding: a click made
    // before the stop existed would otherwise never pan/highlight (desync).
    if (sel) {
      const target = s.find(st => st.stopId === sel);
      if (target) mapRef.current?.panTo([target.lat, target.lng], { animate: true, duration: 0.5 });
    }
  }, [stops, panel, activeDay, isDark, mapReady, renderMarkers]);

  // Restyle on hover/selection change — no refit, no pan guard reset
  useEffect(() => {
    if (!mapReady || !mapRef.current || !layerRef.current) return;
    const { stops: s, panel: p, activeDay: d, isDark: dk, onHoverStop: onH, onSelectStop: onSel, transitLegs: tl } = latestRef.current;
    if (!s.length) return;
    renderMarkers(s, p, d, dk, hoverStop, selectedStop, onH, onSel, true, tl);
    if (selectedStop) {
      const target = s.find(st => st.stopId === selectedStop);
      if (target) mapRef.current?.panTo([target.lat, target.lng], { animate: true, duration: 0.5 });
    }
  }, [hoverStop, selectedStop, mapReady, renderMarkers]);

  // ── Tour controls ────────────────────────────────────────────────────────
  const stopTour = useCallback(() => {
    if (tourTimerRef.current) { clearTimeout(tourTimerRef.current); tourTimerRef.current = null; }
    setPlaying(false);
    onPlayingChange?.(false);
    const { stops: s, activeDay: d } = latestRef.current;
    const L = leafletRef.current;
    if (!L || !mapRef.current || !s.length) return;
    const dayStops = s.filter(st => String(st.dayNum) === String(d));
    if (dayStops.length > 0) fitToVisible(L, dayStops, true, true);
  }, [fitToVisible, onPlayingChange]);

  useEffect(() => {
    if (playing) stopTour();
    userPannedRef.current = false;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panel, activeDay]);

  useEffect(() => () => { if (tourTimerRef.current) clearTimeout(tourTimerRef.current); }, []);

  const startTour = useCallback(() => {
    const { stops: s, activeDay: d, onSelectStop: onSel } = latestRef.current;
    const dayStops = s.filter(st => String(st.dayNum) === String(d));
    if (dayStops.length === 0) return;
    setPlaying(true);
    onPlayingChange?.(true);
    userPannedRef.current = false;
    let idx = 0;
    const step = () => {
      if (idx >= dayStops.length) { stopTour(); return; }
      const stop = dayStops[idx];
      mapRef.current?.flyTo([stop.lat, stop.lng], 15, { duration: 1.0, animate: true });
      // Open popup only after camera settles (avoids Leaflet _leaflet_pos error)
      tourTimerRef.current = setTimeout(() => {
        onSel?.(stop.stopId);
        tourTimerRef.current = setTimeout(() => { idx++; step(); }, 750);
      }, 1150);
    };
    step();
  }, [stopTour, onPlayingChange]);

  // Expose tour control to parent via ref
  useEffect(() => {
    if (!tourControlRef) return;
    tourControlRef.current = { start: startTour, stop: stopTour };
  }, [startTour, stopTour, tourControlRef]);

  const recenter = useCallback(() => {
    const { stops: s, panel: p, activeDay: d } = latestRef.current;
    const L = leafletRef.current;
    if (!L || !mapRef.current || !s.length) return;
    const isDayP = p === 'days';
    const visible = isDayP ? s.filter(st => String(st.dayNum) === String(d)) : s;
    fitToVisible(L, visible, isDayP, true);
    userPannedRef.current = false;
  }, [fitToVisible]);

  // Report which stops actually got a pin, so the timeline can disable clicks on
  // rows that couldn't be geocoded (no dead clicks).
  useEffect(() => {
    if (onMappedStops) onMappedStops(stops.map(s => s.stopId));
  }, [stops, onMappedStops]);

  // ── Selected-stop info card (brief "what is it" description) ───────────────
  useEffect(() => {
    if (!selectedStop) { setInfo(null); return; }
    const stop = stops.find(s => s.stopId === selectedStop);
    if (!stop) { setInfo(null); return; }
    let cancelled = false;
    const fromData = stop.description || '';
    // Restaurants/events/hotels: use the accurate description from our live source
    // (cuisine·rating·price, event date+venue) — Wikipedia fuzzy-search returns
    // unrelated articles for specific venues. Wikipedia is only reliable for the
    // famous landmarks, so reserve it for attractions (with a data fallback).
    if (stop.type !== 'activity') {
      setInfo({ name: stop.name, type: stop.type, detail: stop.detail,
                desc: fromData, wikiTitle: null, loading: false });
      return;
    }
    setInfo({ name: stop.name, type: stop.type, detail: stop.detail, desc: '', wikiTitle: null, loading: true });
    fetchSummary(stop.name, destinationCity).then(res => {
      if (cancelled) return;
      const extract = res && res.extract;
      const desc = extract
        ? (extract.length > 320 ? extract.slice(0, 320).trim() + '…' : extract)
        : fromData;
      setInfo({ name: stop.name, type: stop.type, detail: stop.detail, desc,
                wikiTitle: extract ? (res && res.title) : null, loading: false });
    });
    return () => { cancelled = true; };
  }, [selectedStop, stops]);

  // ── Derived display state ─────────────────────────────────────────────────
  const hasStops    = stops.length > 0;
  const isDayPanel  = panel === 'days';
  const geoRunning  = geocodingProgress.total > 0 && geocodingProgress.done < geocodingProgress.total;
  const geoAllFailed = geocodingProgress.total > 0 && geocodingProgress.done >= geocodingProgress.total && !hasStops;
  const dayStopsCount = isDayPanel ? stops.filter(s => String(s.dayNum) === String(activeDay)).length : 0;
  const showEmptyDay  = hasStops && isDayPanel && !geoRunning && dayStopsCount === 0;

  const btnBase = {
    border: 'none', cursor: 'pointer', backdropFilter: 'blur(8px)',
    boxShadow: '0 2px 8px rgba(0,0,0,0.18)',
    background: isDark ? 'rgba(20,26,38,0.88)' : 'rgba(255,253,250,0.88)',
    color: isDark ? 'rgba(255,255,255,0.72)' : 'rgba(36,31,25,0.72)',
  };

  return (
    <>
      <style>{`
        .marco-popup .leaflet-popup-content-wrapper {
          background: rgba(255,253,250,0.97); color: #241f19;
          border: 1px solid rgba(74,62,48,0.13); border-radius: 13px;
          box-shadow: 0 18px 48px rgba(60,45,30,0.12); padding: 0;
        }
        .marco-popup .leaflet-popup-tip-container { display: none; }
        .marco-popup .leaflet-popup-content { margin: 0; }
        .mp-inner { padding: 10px 14px; }
        .mp-name  { font-weight: 600; font-size: 13px; }
        .mp-detail { font-size: 11px; opacity: 0.66; margin-top: 3px; }
        .mp-detail a { color: inherit; }
        .leaflet-control-zoom { border: none !important; box-shadow: none !important; }
        .leaflet-control-zoom a {
          width: 34px !important; height: 34px !important; line-height: 34px !important;
          background: ${isDark ? 'rgba(20,26,38,0.88)' : 'rgba(255,253,250,0.88)'} !important;
          color: ${isDark ? 'rgba(255,255,255,0.72)' : '#444'} !important;
          border: 1px solid ${isDark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.1)'} !important;
          border-radius: 8px !important; margin-bottom: 4px !important;
          font-weight: 700 !important; backdrop-filter: blur(8px) !important;
          box-shadow: 0 2px 8px rgba(0,0,0,0.18) !important;
        }
        .leaflet-control-zoom a:hover {
          background: ${isDark ? 'rgba(30,37,52,0.95)' : 'rgba(245,243,240,0.95)'} !important;
        }
        @keyframes mapPulse {
          0%,100% { opacity: 0.4; transform: scale(1); }
          50%      { opacity: 0.9; transform: scale(1.04); }
        }
      `}</style>

      <div style={expanded
        ? { position: 'fixed', inset: 0, zIndex: 2000, background: isDark ? '#111622' : '#f7f5f0' }
        : { width: '100%', height: '100%', position: 'relative' }
      }>
        {/* Loading overlay — only while geocoding is in progress or map not yet ready */}
        {(!hasStops || geoRunning) && !geoAllFailed && (
          <div style={{
            position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column',
            alignItems: 'center', justifyContent: 'center', zIndex: 500,
            pointerEvents: 'none', gap: 10,
          }}>
            {!hasStops && (
              <div style={{
                fontSize: 12, fontWeight: 600,
                color: isDark ? 'rgba(255,255,255,0.45)' : 'rgba(0,0,0,0.35)',
                animation: 'mapPulse 1.8s ease-in-out infinite',
              }}>
                {geocodingProgress.total > 0
                  ? `Finding locations… ${Math.round((geocodingProgress.done / geocodingProgress.total) * 100)}%`
                  : 'Finding locations…'}
              </div>
            )}
            {!hasStops && geocodingProgress.total > 0 && (
              <div style={{ width: 120, height: 3, borderRadius: 999, background: isDark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.08)', overflow: 'hidden' }}>
                <div style={{ height: '100%', width: `${Math.round((geocodingProgress.done / geocodingProgress.total) * 100)}%`, borderRadius: 999, background: isDark ? '#42c0e6' : '#0d6e87', transition: 'width 0.3s ease' }} />
              </div>
            )}
          </div>
        )}

        {/* Geocoding done but nothing found at all */}
        {geoAllFailed && (
          <div style={{
            position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center',
            zIndex: 500, pointerEvents: 'none',
            fontSize: 12, fontWeight: 600,
            color: isDark ? 'rgba(255,255,255,0.35)' : 'rgba(0,0,0,0.28)',
          }}>
            Couldn't locate stops for this trip
          </div>
        )}

        {/* Bug fix C: empty-day state only after geocoding is done */}
        {showEmptyDay && (
          <div style={{
            position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center',
            zIndex: 500, pointerEvents: 'none',
            fontSize: 12, fontWeight: 600,
            color: isDark ? 'rgba(255,255,255,0.35)' : 'rgba(0,0,0,0.28)',
          }}>
            No mapped locations for this day
          </div>
        )}

        <div ref={containerRef} style={{ width: '100%', height: '100%' }} />

        {/* Selected-stop info window — brief description of what was clicked */}
        {info && (
          <div style={{
            position: 'absolute', top: 50, right: 10, zIndex: 850, width: 248, maxWidth: 'calc(100% - 20px)',
            background: isDark ? 'rgba(20,26,38,0.94)' : 'rgba(255,253,250,0.96)',
            border: `1px solid ${isDark ? 'rgba(255,255,255,0.1)' : 'rgba(74,62,48,0.13)'}`,
            borderRadius: 12, padding: '12px 14px', backdropFilter: 'blur(10px)',
            boxShadow: '0 12px 36px rgba(0,0,0,0.22)',
            color: isDark ? 'rgba(255,255,255,0.86)' : 'rgba(36,31,25,0.9)',
          }}>
            <button
              onClick={() => { setInfo(null); onSelectStop?.(null); }}
              title="Close"
              style={{ position: 'absolute', top: 8, right: 8, border: 'none', background: 'transparent',
                cursor: 'pointer', color: 'inherit', opacity: 0.55, fontSize: 14, lineHeight: 1, padding: 2 }}
            >✕</button>
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, marginBottom: 6, paddingRight: 16 }}>
              <span style={{ width: 9, height: 9, borderRadius: '50%', flexShrink: 0,
                background: TYPE_COLORS[info.type] || '#2c7a55' }} />
              <span style={{ fontWeight: 700, fontSize: 13.5, lineHeight: 1.25 }}>{info.name}</span>
            </div>
            {info.detail && (
              <div style={{ fontSize: 11, opacity: 0.6, marginBottom: 6 }}>{info.detail}</div>
            )}
            <div style={{ fontSize: 12, lineHeight: 1.5, opacity: 0.85 }}>
              {info.loading
                ? 'Loading description…'
                : (info.desc || 'No description available for this spot — tap the marker for map details.')}
            </div>
            {!info.loading && info.desc && (
              <a
                href={info.wikiTitle
                  ? `https://en.wikipedia.org/wiki/${encodeURIComponent(info.wikiTitle.replace(/\s+/g, '_'))}`
                  : `https://en.wikipedia.org/w/index.php?search=${encodeURIComponent(info.name)}`}
                target="_blank" rel="noopener noreferrer"
                style={{ display: 'inline-block', marginTop: 8, fontSize: 11, fontWeight: 600,
                  color: isDark ? '#42c0e6' : '#0d6e87', textDecoration: 'none' }}
              >Read more ↗</a>
            )}
          </div>
        )}

        {/* Expand / collapse */}
        <div style={{ position: 'absolute', top: 10, right: 10, zIndex: 800 }}>
          <button
            onClick={() => setExpanded(e => !e)}
            title={expanded ? 'Close fullscreen' : 'Expand map'}
            style={{ ...btnBase, width: 30, height: 30, borderRadius: 8, fontSize: 13, display: 'flex', alignItems: 'center', justifyContent: 'center', border: `1px solid ${isDark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.1)'}` }}
          >
            {expanded ? '✕' : '⛶'}
          </button>
        </div>

        {/* Recenter */}
        {hasStops && (
          <div style={{ position: 'absolute', bottom: 100, right: 10, zIndex: 800 }}>
            <button
              onClick={recenter}
              title="Recenter"
              style={{ ...btnBase, width: 34, height: 34, borderRadius: 8, fontSize: 16, display: 'flex', alignItems: 'center', justifyContent: 'center', border: `1px solid ${isDark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.1)'}` }}
            >
              ⊕
            </button>
          </div>
        )}

        {/* Legend */}
        {hasStops && (
          <div style={{
            position: 'absolute', bottom: 40, left: 12, zIndex: 800,
            background: isDark ? 'rgba(20,26,38,0.92)' : 'rgba(255,253,250,0.92)',
            border: `1px solid ${isDark ? 'rgba(255,255,255,0.08)' : 'rgba(74,62,48,0.11)'}`,
            borderRadius: 10, padding: '5px 10px', fontSize: 11,
            backdropFilter: 'blur(8px)', display: 'flex', flexWrap: 'wrap', gap: 10, maxWidth: 320,
            color: isDark ? 'rgba(255,255,255,0.65)' : 'rgba(36,31,25,0.65)',
          }}>
            {[['#0d6e87','Flights'],['#a9712f','Stay'],['#2c7a55','Explore']].map(([c, l]) => (
              <span key={l} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                <span style={{ width: 8, height: 8, borderRadius: '50%', background: c, display: 'inline-block' }} />
                {l}
              </span>
            ))}
            {unmappedStops.length > 0 && (
              <span style={{ color: isDark ? 'rgba(255,255,255,0.35)' : 'rgba(36,31,25,0.35)' }}>
                · {unmappedStops.length} stop{unmappedStops.length !== 1 ? 's' : ''} couldn't be located
              </span>
            )}
          </div>
        )}
      </div>
    </>
  );
}
