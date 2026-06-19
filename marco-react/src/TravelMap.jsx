import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import 'leaflet/dist/leaflet.css';
import { sanitizeText } from './sanitize';

const NOMINATIM   = 'https://nominatim.openstreetmap.org/search';
const TILE_LIGHT  = 'https://{s}.basemaps.cartocdn.com/rastertiles/light_all/{z}/{x}/{y}{r}.png';
const TILE_DARK   = 'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png';

const GEO_CACHE_KEY = 'marco_geo_cache_v1';

function getGeoCache() {
  try { return JSON.parse(sessionStorage.getItem(GEO_CACHE_KEY) || '{}'); } catch { return {}; }
}
function setGeoCache(cache) {
  try { sessionStorage.setItem(GEO_CACHE_KEY, JSON.stringify(cache)); } catch { /* quota */ }
}

const TYPE_COLORS = {
  flight:      '#0d6e87',
  hotel:       '#a9712f',
  checkin:     '#a9712f',
  checkout:    '#a9712f',
  meal:        '#b04a30',
  event:       '#7a4fb0',
  activity:    '#2c7a55',
  free:        '#2c7a55',
  destination: '#0d6e87',
  airport:     '#0d6e87',
};

const sleep = ms => new Promise(r => setTimeout(r, ms));

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

const CITY_COORDS = {
  'new york': { lat: 40.7128, lng: -74.0060 },
  tokyo: { lat: 35.6762, lng: 139.6503 },
  paris: { lat: 48.8566, lng: 2.3522 },
  london: { lat: 51.5074, lng: -0.1278 },
  berlin: { lat: 52.5200, lng: 13.4050 },
  barcelona: { lat: 41.3874, lng: 2.1686 },
};

function makeStopId(dayNum, idx) {
  return `d${String(dayNum)}_i${idx}`;
}

function validCoord(lat, lng) {
  return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
}

function coordsFrom(value) {
  if (!value) return null;
  if (Array.isArray(value) && value.length >= 2) {
    const lat = Number(value[0]);
    const lng = Number(value[1]);
    return validCoord(lat, lng) ? { lat, lng } : null;
  }
  if (typeof value !== 'object') return null;

  const lat = Number(value.lat ?? value.latitude);
  const lng = Number(value.lng ?? value.lon ?? value.longitude);
  if (validCoord(lat, lng)) return { lat, lng };

  return coordsFrom(value.coordinates)
    || coordsFrom(value.geo)
    || coordsFrom(value.location)
    || coordsFrom(value.place);
}

function placeNameFrom(item = {}) {
  return cleanPlaceName(item.place || item.name || item.title || item.location_name || '');
}

function fallbackCoord(center, dayNum, idx) {
  if (!center) return null;
  const seed = (Number(dayNum) || 1) * 17 + idx * 11;
  const angle = seed * 0.77;
  const radius = 0.012 + ((idx % 5) * 0.004);
  return {
    lat: center.lat + Math.sin(angle) * radius,
    lng: center.lng + Math.cos(angle) * radius,
  };
}

async function geocode(q) {
  const cache = getGeoCache();
  if (cache[q]) return cache[q];
  try {
    const r = await fetch(
      `${NOMINATIM}?q=${encodeURIComponent(q)}&format=json&limit=1&accept-language=en`,
      { headers: { 'User-Agent': 'Marco-Travel-Planner/1.0' } }
    );
    const d = await r.json();
    if (d?.length) {
      const result = { lat: parseFloat(d[0].lat), lng: parseFloat(d[0].lon) };
      const updated = { ...getGeoCache(), [q]: result };
      setGeoCache(updated);
      return result;
    }
  } catch { return null; }
  return null;
}

// Strip verb phrases that confuse Nominatim ("Visit the X" → "X")
const ACTIVITY_PREFIX_RE = /^(visit|explore|discover|tour\s+of|tour|see\s+the|see|attend|try|check\s+out|head\s+to|go\s+to|walk\s+to|walk\s+through|stroll\s+through|stroll\s+along|hike\s+to|hike|take\s+a|enjoy|experience|browse|shop\s+at|shop\s+in|dine\s+at|eat\s+at|lunch\s+at|dinner\s+at|breakfast\s+at|stop\s+at|stop\s+by|catch\s+a|watch\s+the|watch\s+a)\s+/i;

function cleanPlaceName(title) {
  return title
    .replace(/^Check (in|out)\s+[—–-]\s*/i, '')
    .replace(ACTIVITY_PREFIX_RE, '')
    .replace(/^the\s+/i, '')
    .trim();
}

async function geocodeWithFallback(name, city) {
  // 1. cleaned name + city
  const geo = await geocode(`${name}, ${city}`);
  if (geo) return geo;
  await sleep(100);
  // 2. original name without city (broader search)
  return geocode(name);
}

function markerHtml(number, color, active) {
  const s = active ? 34 : 26;
  const fs = active ? 13 : 11;
  const glow = active ? `, 0 0 0 5px ${color}44` : '';
  return `<div style="width:${s}px;height:${s}px;border-radius:50%;background:${color};` +
    `display:flex;align-items:center;justify-content:center;color:#fff;` +
    `font:700 ${fs}px system-ui,sans-serif;border:2.5px solid #fff;` +
    `box-shadow:0 3px 10px rgba(0,0,0,.4)${glow};transition:all 0.15s;">${number}</div>`;
}

export default function TravelMap({
  itinerary = [],
  coords, destinationCity, hotels = [], activities = [],
  panel = 'overview', activeDay = 1,
  isDark = false,
  hoverStop = null, selectedStop = null,
  onHoverStop, onSelectStop,
}) {
  const containerRef = useRef(null);
  const mapRef       = useRef(null);
  const tileRef      = useRef(null);
  const layerRef     = useRef(null);
  const isDarkRef    = useRef(isDark);

  const [stops, setStops] = useState([]);
  const [selfCoords, setSelfCoords] = useState(null);
  const [geocodingProgress, setGeocodingProgress] = useState({ done: 0, total: 0 });
  const destinationKey = String(destinationCity || '').trim().toLowerCase();
  const propCoords = useMemo(() => coordsFrom(coords), [coords]);
  const itineraryList = useMemo(() => asArray(itinerary), [itinerary]);
  const hotelList = useMemo(() => asArray(hotels), [hotels]);
  const activityList = useMemo(() => asArray(activities), [activities]);
  const activeCoords = propCoords || CITY_COORDS[destinationKey] || selfCoords;

  useEffect(() => { isDarkRef.current = isDark; }, [isDark]);

  // Geocode destination fallback
  useEffect(() => {
    if (coords || CITY_COORDS[destinationKey] || !destinationCity) return;
    let cancelled = false;
    geocode(destinationCity).then(c => { if (c && !cancelled) setSelfCoords(c); });
    return () => { cancelled = true; };
  }, [coords, destinationCity, destinationKey]);

  // Build + geocode stops
  useEffect(() => {
    if (!activeCoords) return;
    let cancelled = false;

    const run = async () => {
      const result = [];
      const seen = new Set();
      let order = 1;

      const addStop = (stop) => {
        if (!validCoord(stop.lat, stop.lng)) return;
        const key = `${String(stop.name).toLowerCase()}|${Number(stop.lat).toFixed(4)}|${Number(stop.lng).toFixed(4)}`;
        if (seen.has(key)) return;
        seen.add(key);
        result.push({ ...stop, order: order++ });
      };

      // Collect all geocoding tasks upfront so we can show progress
      const tasks = [];

      if (itineraryList.length) {
        for (let di = 0; di < itineraryList.length; di++) {
          const day = itineraryList[di];
          const items = asArray(day.items);
          for (let ii = 0; ii < items.length; ii++) {
            const item = items[ii];
            if (item.type === 'free' || item.type === 'flight') continue;
            const name = placeNameFrom(item);
            if (!name || /^free time$/i.test(name)) continue;
            tasks.push({ kind: 'itinerary', day, item, ii, name });
          }
        }
      }

      for (let i = 0; i < hotelList.length; i++) {
        const h = hotelList[i];
        const name = placeNameFrom(h);
        if (name) tasks.push({ kind: 'hotel', h, i, name });
      }

      for (let i = 0; i < activityList.length; i++) {
        const a = activityList[i];
        const name = placeNameFrom(a);
        if (name) tasks.push({ kind: 'activity', a, i, name });
      }

      setGeocodingProgress({ done: 0, total: tasks.length });

      // Process in parallel batches of 5
      const BATCH = 5;
      for (let b = 0; b < tasks.length; b += BATCH) {
        if (cancelled) return;
        const batch = tasks.slice(b, b + BATCH);
        await Promise.all(batch.map(async (task) => {
          if (cancelled) return;
          if (task.kind === 'itinerary') {
            const { day, item, ii, name } = task;
            const directGeo = coordsFrom(item);
            const geo = directGeo || await geocodeWithFallback(name, destinationCity) || fallbackCoord(activeCoords, day.day, ii);
            if (geo && !cancelled) {
              addStop({
                stopId: makeStopId(day.day, ii),
                dayNum: day.day,
                itemIdx: ii,
                type: item.type,
                name,
                detail: [item.time, item.detail || item.transit].filter(Boolean).join(' · '),
                lat: geo.lat,
                lng: geo.lng,
              });
            }
            if (!directGeo) await sleep(60);
          } else if (task.kind === 'hotel') {
            const { h, i, name } = task;
            const directGeo = coordsFrom(h);
            const geo = directGeo || await geocode(`${name}, ${destinationCity}`) || fallbackCoord(activeCoords, 1, i);
            if (geo && !cancelled) addStop({ stopId: `hotel_${i}`, dayNum: 1, itemIdx: i, type: 'hotel', name, detail: h.area || h.address || '', lat: geo.lat, lng: geo.lng });
            if (!directGeo) await sleep(60);
          } else if (task.kind === 'activity') {
            const { a, i, name } = task;
            const directGeo = coordsFrom(a);
            const geo = directGeo || await geocode(`${name}, ${destinationCity}`) || fallbackCoord(activeCoords, 1, i + hotelList.length);
            if (geo && !cancelled) addStop({ stopId: `act_${i}`, dayNum: 1, itemIdx: i + hotelList.length, type: a.type || 'activity', name, detail: a.category || a.detail || '', lat: geo.lat, lng: geo.lng });
            if (!directGeo) await sleep(60);
          }
        }));
        if (!cancelled) setGeocodingProgress({ done: Math.min(b + BATCH, tasks.length), total: tasks.length });
      }

      if (!cancelled) setStops(result);
    };

    run();
    return () => { cancelled = true; };
  }, [itineraryList, hotelList, activityList, activeCoords, destinationCity]);

  // Init map
  useEffect(() => {
    if (!activeCoords || !containerRef.current || mapRef.current) return;
    import('leaflet').then(({ default: L }) => {
      const map = L.map(containerRef.current, {
        center: [activeCoords.lat, activeCoords.lng],
        zoom: 13,
        zoomControl: false,
        attributionControl: false,
      });
      tileRef.current = L.tileLayer(isDarkRef.current ? TILE_DARK : TILE_LIGHT, {
        maxZoom: 19, crossOrigin: true,
      }).addTo(map);
      L.control.zoom({ position: 'bottomright' }).addTo(map);
      layerRef.current = L.layerGroup().addTo(map);
      mapRef.current = map;
    });
    return () => {
      if (mapRef.current) {
        mapRef.current.remove();
        mapRef.current = null; tileRef.current = null; layerRef.current = null;
      }
    };
  }, [activeCoords]);

  // Swap basemap on theme change
  useEffect(() => {
    if (!mapRef.current) return;
    import('leaflet').then(({ default: L }) => {
      if (tileRef.current) mapRef.current.removeLayer(tileRef.current);
      tileRef.current = L.tileLayer(isDark ? TILE_DARK : TILE_LIGHT, { maxZoom: 19, crossOrigin: true }).addTo(mapRef.current);
    });
  }, [isDark]);

  // Always-current ref so effects never read stale prop values (fixes stale closure bug).
  // Updated in useLayoutEffect so it's ready before any useEffect reads it.
  const latestRef = useRef({});
  useLayoutEffect(() => {
    latestRef.current = { stops, panel, activeDay, isDark, hoverStop, selectedStop, onHoverStop, onSelectStop };
  });

  const renderMarkers = useCallback((L, allStops, curPanel, curDay, dark, hover, selected, onHover, onSelect, noFit) => {
    if (!mapRef.current || !layerRef.current) return;
    layerRef.current.clearLayers();

    const isDayPanel = curPanel === 'days';
    const visibleStops = isDayPanel ? allStops.filter(s => String(s.dayNum) === String(curDay)) : allStops;

    visibleStops.forEach((stop, idx) => {
      const number  = isDayPanel ? (idx + 1) : stop.order;
      const color   = TYPE_COLORS[stop.type] || '#2c7a55';
      const active  = hover === stop.stopId || selected === stop.stopId;

      const icon = L.divIcon({
        className: '',
        html: markerHtml(number, color, active),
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
      marker.on('mouseover', () => { onHover?.(stop.stopId); marker.openPopup(); });
      marker.on('mouseout',  () => onHover?.(null));
      marker.on('click',     () => {
        onSelect?.(stop.stopId);
        mapRef.current?.panTo([stop.lat, stop.lng], { animate: true });
        marker.openPopup();
      });
      marker.addTo(layerRef.current);
      if (selected === stop.stopId) {
        setTimeout(() => marker.openPopup(), 0);
      }
    });

    if (isDayPanel && visibleStops.length >= 2) {
      const accentColor = dark ? '#42c0e6' : '#0d6e87';
      L.polyline(visibleStops.map(s => [s.lat, s.lng]), {
        color: accentColor, weight: 2.5, opacity: 0.65, dashArray: '1 8', lineCap: 'round',
      }).addTo(layerRef.current);
    }

    if (!noFit && visibleStops.length > 0) {
      try {
        const bounds = L.latLngBounds(visibleStops.map(s => [s.lat, s.lng]));
        mapRef.current.fitBounds(bounds, { padding: [55, 55], maxZoom: isDayPanel ? 14 : 12 });
      } catch { /* ignore invalid bounds */ }
    }

    // Use rAF instead of setTimeout — fires after paint, no timer leak
    requestAnimationFrame(() => mapRef.current?.invalidateSize());
  }, []);

  // Full render + fitBounds when panel/day/stops/theme changes
  useEffect(() => {
    if (!mapRef.current || !layerRef.current) return;
    const { stops: s, panel: p, activeDay: d, isDark: dk, hoverStop: h, selectedStop: sel, onHoverStop: onH, onSelectStop: onSel } = latestRef.current;
    if (!s.length) return;
    import('leaflet').then(({ default: L }) => {
      renderMarkers(L, s, p, d, dk, h, sel, onH, onSel, false);
    });
  }, [stops, panel, activeDay, isDark, renderMarkers]);

  // Restyle + pan when hover/selection changes (no refit)
  useEffect(() => {
    if (!mapRef.current || !layerRef.current) return;
    const { stops: s, panel: p, activeDay: d, isDark: dk, onHoverStop: onH, onSelectStop: onSel } = latestRef.current;
    if (!s.length) return;
    import('leaflet').then(({ default: L }) => {
      renderMarkers(L, s, p, d, dk, hoverStop, selectedStop, onH, onSel, true);
      if (selectedStop) {
        const target = s.find(st => st.stopId === selectedStop);
        if (target) mapRef.current?.panTo([target.lat, target.lng], { animate: true });
      }
    });
  }, [hoverStop, selectedStop, renderMarkers]);

  const hasStops = stops.length > 0;

  return (
    <>
      <style>{`
        .marco-popup .leaflet-popup-content-wrapper {
          background: rgba(255,253,250,0.97);
          color: #241f19;
          border: 1px solid rgba(74,62,48,0.13);
          border-radius: 13px;
          box-shadow: 0 18px 48px rgba(60,45,30,0.12);
          padding: 0;
        }
        .marco-popup .leaflet-popup-tip-container { display: none; }
        .marco-popup .leaflet-popup-content { margin: 0; }
        .mp-inner { padding: 10px 14px; }
        .mp-name   { font-weight: 600; font-size: 13px; }
        .mp-detail { font-size: 11px; opacity: 0.66; margin-top: 3px; }
        .leaflet-control-zoom { border: none !important; box-shadow: 0 2px 8px rgba(0,0,0,0.18) !important; }
        .leaflet-control-zoom a { background: #fff !important; color: #444 !important; border: 1px solid rgba(0,0,0,0.1) !important; border-radius: 8px !important; margin-bottom: 4px !important; font-weight: 600 !important; }
        .leaflet-control-zoom a:hover { background: #f5f5f5 !important; }
        @keyframes mapPulse {
          0%   { opacity: 0.4; transform: scale(1); }
          50%  { opacity: 0.9; transform: scale(1.04); }
          100% { opacity: 0.4; transform: scale(1); }
        }
      `}</style>

      <div style={{ width: '100%', height: '100%', position: 'relative' }}>
        {!hasStops && (() => {
          const { done, total } = geocodingProgress;
          const pct = total > 0 ? Math.round((done / total) * 100) : 0;
          const showBar = total > 0;
          return (
            <div style={{
              position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column',
              alignItems: 'center', justifyContent: 'center', zIndex: 500,
              pointerEvents: 'none', gap: 10,
            }}>
              <div style={{
                fontSize: 12, fontWeight: 600,
                color: isDark ? 'rgba(255,255,255,0.45)' : 'rgba(0,0,0,0.35)',
                animation: 'mapPulse 1.8s ease-in-out infinite',
              }}>
                {showBar ? `Finding locations… ${pct}%` : 'Finding locations…'}
              </div>
              {showBar && (
                <div style={{ width: 120, height: 3, borderRadius: 999, background: isDark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.08)', overflow: 'hidden' }}>
                  <div style={{ height: '100%', width: `${pct}%`, borderRadius: 999, background: isDark ? '#42c0e6' : '#0d6e87', transition: 'width 0.3s ease' }} />
                </div>
              )}
            </div>
          );
        })()}

        <div ref={containerRef} style={{ width: '100%', height: '100%' }} />

        {hasStops && (
          <div style={{
            position: 'absolute', bottom: 40, left: 12, zIndex: 800,
            background: isDark ? 'rgba(20,26,38,0.92)' : 'rgba(255,253,250,0.92)',
            border: `1px solid ${isDark ? 'rgba(255,255,255,0.08)' : 'rgba(74,62,48,0.11)'}`,
            borderRadius: 10, padding: '5px 10px', fontSize: 11,
            backdropFilter: 'blur(8px)',
            display: 'flex', gap: 10,
            color: isDark ? 'rgba(255,255,255,0.65)' : 'rgba(36,31,25,0.65)',
          }}>
            {[['#0d6e87','Flights'],['#a9712f','Stay'],['#2c7a55','Explore']].map(([c, l]) => (
              <span key={l} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                <span style={{ width: 8, height: 8, borderRadius: '50%', background: c, display: 'inline-block' }} />
                {l}
              </span>
            ))}
          </div>
        )}
      </div>
    </>
  );
}
