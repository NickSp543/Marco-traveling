import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import 'leaflet/dist/leaflet.css';
import { sanitizeText } from './sanitize';

const NOMINATIM   = 'https://nominatim.openstreetmap.org/search';
const TILE_LIGHT  = 'https://{s}.basemaps.cartocdn.com/rastertiles/light_all/{z}/{x}/{y}{r}.png';
const TILE_DARK   = 'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png';

const GEO_CACHE_KEY = 'marco_geo_cache_v1';
const GEO_MISS = '__MISS__'; // negative-cache sentinel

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

const ACTIVITY_PREFIX_RE = /^(visit|explore|discover|tour\s+of|tour|see\s+the|see|attend|try|check\s+out|head\s+to|go\s+to|walk\s+to|walk\s+through|stroll\s+through|stroll\s+along|hike\s+to|hike|take\s+a|enjoy|experience|browse|shop\s+at|shop\s+in|dine\s+at|eat\s+at|lunch\s+at|dinner\s+at|breakfast\s+at|stop\s+at|stop\s+by|catch\s+a|watch\s+the|watch\s+a)\s+/i;

function cleanPlaceName(title) {
  return title
    .replace(/^Check (in|out)\s+[—–-]\s*/i, '')
    .replace(ACTIVITY_PREFIX_RE, '')
    .replace(/^the\s+/i, '')
    .trim();
}

// Module-level timestamp so rate-limit applies across all calls in this page session
let lastGeoRequestTime = 0;

async function geocodeSerial(q) {
  const cache = getGeoCache();
  if (cache[q] === GEO_MISS) return null;
  if (cache[q] && typeof cache[q] === 'object') return cache[q];

  // Enforce ≤ 1 req/s against Nominatim
  const gap = 1100 - (Date.now() - lastGeoRequestTime);
  if (gap > 0) await sleep(gap);
  lastGeoRequestTime = Date.now();

  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000); // 5 s timeout per request
    const r = await fetch(
      `${NOMINATIM}?q=${encodeURIComponent(q)}&format=json&limit=1&accept-language=en`,
      { signal: ctrl.signal, headers: { 'User-Agent': 'Marco-Travel-Planner/1.0', 'Referer': window.location.origin } }
    );
    clearTimeout(timer);
    const d = await r.json();
    if (d?.length) {
      const result = { lat: parseFloat(d[0].lat), lng: parseFloat(d[0].lon) };
      setGeoCache({ ...getGeoCache(), [q]: result });
      return result;
    }
  } catch { /* timeout / network error */ }

  setGeoCache({ ...getGeoCache(), [q]: GEO_MISS });
  return null;
}

async function geocodeWithFallback(name, city) {
  const geo = await geocodeSerial(`${name}, ${city}`);
  if (geo) return geo;
  // Only try bare name if it hasn't been tried before (avoids an extra 1100ms wait for known misses)
  const cache = getGeoCache();
  if (cache[name] === GEO_MISS) return null;
  return geocodeSerial(name);
}

function markerHtml(label, color, active) {
  const s = active ? 34 : 26;
  const fs = active ? 12 : 10;
  const glow = active ? `, 0 0 0 5px ${color}44` : '';
  return `<div style="width:${s}px;height:${s}px;border-radius:50%;background:${color};` +
    `display:flex;align-items:center;justify-content:center;color:#fff;` +
    `font:700 ${fs}px system-ui,sans-serif;border:2.5px solid #fff;` +
    `box-shadow:0 3px 10px rgba(0,0,0,.4)${glow};transition:all 0.15s;">${label}</div>`;
}

export default function TravelMap({
  itinerary = [],
  coords, destinationCity, hotels = [], activities = [],
  panel = 'overview', activeDay = 1,
  isDark = false,
  hoverStop = null, selectedStop = null,
  onHoverStop, onSelectStop,
  transitLegs = [],
}) {
  const containerRef  = useRef(null);
  const mapRef        = useRef(null);
  const tileRef       = useRef(null);
  const layerRef      = useRef(null);
  const isDarkRef     = useRef(isDark);
  const tourTimerRef  = useRef(null);
  const userPannedRef = useRef(false); // true after user manually zooms/pans

  const [stops, setStops]                   = useState([]);
  const [unmappedStops, setUnmappedStops]   = useState([]);
  const [selfCoords, setSelfCoords]         = useState(null);
  const [geocodingProgress, setGeocodingProgress] = useState({ done: 0, total: 0 });
  const [playing, setPlaying]               = useState(false);
  const [expanded, setExpanded]             = useState(false);

  const destinationKey  = String(destinationCity || '').trim().toLowerCase();
  const propCoords      = useMemo(() => coordsFrom(coords), [coords]);
  const itineraryList   = useMemo(() => asArray(itinerary), [itinerary]);
  const hotelList       = useMemo(() => asArray(hotels), [hotels]);
  const activityList    = useMemo(() => asArray(activities), [activities]);
  const activeCoords    = propCoords || CITY_COORDS[destinationKey] || selfCoords;

  useEffect(() => { isDarkRef.current = isDark; }, [isDark]);

  // Geocode destination fallback (only when no coord source)
  useEffect(() => {
    if (coords || CITY_COORDS[destinationKey] || !destinationCity) return;
    let cancelled = false;
    geocodeSerial(destinationCity).then(c => { if (c && !cancelled) setSelfCoords(c); });
    return () => { cancelled = true; };
  }, [coords, destinationCity, destinationKey]);

  // Build + geocode stops — serial, ≤ 1 req/s, shows stops incrementally as they're found
  useEffect(() => {
    if (!activeCoords) return;
    let cancelled = false;

    const run = async () => {
      const result   = [];
      const unmapped = [];
      const seen     = new Set();
      let order = 1;

      const addStop = (stop) => {
        if (!validCoord(stop.lat, stop.lng)) return false;
        const key = `${String(stop.name).toLowerCase()}|${Number(stop.lat).toFixed(4)}|${Number(stop.lng).toFixed(4)}`;
        if (seen.has(key)) return false;
        seen.add(key);
        result.push({ ...stop, order: order++ });
        return true;
      };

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

      for (let ti = 0; ti < tasks.length; ti++) {
        if (cancelled) break; // break, not return — we still commit what we have below
        const task = tasks[ti];

        if (task.kind === 'itinerary') {
          const { day, item, ii, name } = task;
          const directGeo = coordsFrom(item);
          if (directGeo) {
            addStop({
              stopId: makeStopId(day.day, ii), dayNum: day.day, itemIdx: ii,
              type: item.type, name,
              detail: [item.time, item.detail || item.transit].filter(Boolean).join(' · '),
              lat: directGeo.lat, lng: directGeo.lng,
            });
          } else {
            const geo = await geocodeWithFallback(name, destinationCity);
            if (cancelled) break;
            if (geo) {
              if (addStop({
                stopId: makeStopId(day.day, ii), dayNum: day.day, itemIdx: ii,
                type: item.type, name,
                detail: [item.time, item.detail || item.transit].filter(Boolean).join(' · '),
                lat: geo.lat, lng: geo.lng,
              })) setStops([...result]); // show on map immediately
            } else {
              unmapped.push({ name, day: day.day });
            }
          }

        } else if (task.kind === 'hotel') {
          const { h, i, name } = task;
          const directGeo = coordsFrom(h);
          if (directGeo) {
            addStop({ stopId: `hotel_${i}`, dayNum: 1, itemIdx: i, type: 'hotel', name, detail: h.area || h.address || '', lat: directGeo.lat, lng: directGeo.lng });
          } else {
            const geo = await geocodeSerial(`${name}, ${destinationCity}`);
            if (cancelled) break;
            if (geo) {
              if (addStop({ stopId: `hotel_${i}`, dayNum: 1, itemIdx: i, type: 'hotel', name, detail: h.area || h.address || '', lat: geo.lat, lng: geo.lng }))
                setStops([...result]);
            } else {
              unmapped.push({ name, day: 1 });
            }
          }

        } else if (task.kind === 'activity') {
          const { a, i, name } = task;
          const directGeo = coordsFrom(a);
          if (directGeo) {
            addStop({ stopId: `act_${i}`, dayNum: 1, itemIdx: i + hotelList.length, type: a.type || 'activity', name, detail: a.category || a.detail || '', lat: directGeo.lat, lng: directGeo.lng });
          } else {
            const geo = await geocodeSerial(`${name}, ${destinationCity}`);
            if (cancelled) break;
            if (geo) {
              if (addStop({ stopId: `act_${i}`, dayNum: 1, itemIdx: i + hotelList.length, type: a.type || 'activity', name, detail: a.category || a.detail || '', lat: geo.lat, lng: geo.lng }))
                setStops([...result]);
            } else {
              unmapped.push({ name, day: 1 });
            }
          }
        }

        setGeocodingProgress({ done: ti + 1, total: tasks.length });
      }

      // Commit final state regardless of whether we were cancelled mid-run
      setStops([...result]);
      setUnmappedStops(unmapped);
    };

    run();
    return () => { cancelled = true; };
  }, [itineraryList, hotelList, activityList, activeCoords, destinationCity]);

  // Init map with smooth interaction options
  useEffect(() => {
    if (!activeCoords || !containerRef.current || mapRef.current) return;
    import('leaflet').then(({ default: L }) => {
      const map = L.map(containerRef.current, {
        center: [activeCoords.lat, activeCoords.lng],
        zoom: 13,
        zoomControl: false,
        attributionControl: false,
        scrollWheelZoom: true,
        wheelPxPerZoomLevel: 120,
        wheelDebounceTime: 30,
        zoomSnap: 0.25,
        zoomDelta: 0.5,
        zoomAnimation: true,
        fadeAnimation: true,
        inertia: true,
        inertiaDeceleration: 2500,
        worldCopyJump: true,
        doubleClickZoom: true,
      });
      tileRef.current = L.tileLayer(isDarkRef.current ? TILE_DARK : TILE_LIGHT, {
        maxZoom: 19, crossOrigin: true,
      }).addTo(map);
      L.control.zoom({ position: 'bottomright' }).addTo(map);
      layerRef.current = L.layerGroup().addTo(map);

      // After user manually pans/zooms, stop auto-fitting until day/panel changes
      map.on('zoomend dragend', () => { userPannedRef.current = true; });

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

  // Invalidate size after expand/collapse
  useEffect(() => {
    if (!mapRef.current) return;
    requestAnimationFrame(() => mapRef.current?.invalidateSize());
  }, [expanded]);

  // Always-current ref so callbacks never read stale prop values
  const latestRef = useRef({});
  useLayoutEffect(() => {
    latestRef.current = { stops, panel, activeDay, isDark, hoverStop, selectedStop, onHoverStop, onSelectStop, transitLegs };
  });

  const fitToVisible = useCallback((L, visibleStops, isDayPanel, animate = true) => {
    if (!mapRef.current || visibleStops.length === 0) return;
    try {
      const bounds = L.latLngBounds(visibleStops.map(s => [s.lat, s.lng]));
      if (animate) {
        mapRef.current.flyToBounds(bounds, { padding: [55, 55], maxZoom: isDayPanel ? 14 : 12, duration: 0.6 });
      } else {
        mapRef.current.fitBounds(bounds, { padding: [55, 55], maxZoom: isDayPanel ? 14 : 12 });
      }
    } catch { /* ignore invalid bounds */ }
  }, []);

  const getVisibleStops = useCallback((allStops, curPanel, curDay) => {
    if (curPanel === 'days') return allStops.filter(s => String(s.dayNum) === String(curDay));
    // Overview: all stops sorted by day then item index
    return [...allStops].sort((a, b) => a.dayNum - b.dayNum || a.itemIdx - b.itemIdx);
  }, []);

  const renderMarkers = useCallback((L, allStops, curPanel, curDay, dark, hover, selected, onHover, onSelect, noFit, txLegs) => {
    if (!mapRef.current || !layerRef.current) return;
    layerRef.current.clearLayers();

    const isDayPanel   = curPanel === 'days';
    const visibleStops = getVisibleStops(allStops, curPanel, curDay);
    const accentColor  = dark ? '#42c0e6' : '#0d6e87';

    visibleStops.forEach((stop, idx) => {
      // Overview: label by day number; Day panel: label 1..N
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
      // hover = highlight + tooltip only when no selection popup is open
      marker.on('mouseover', () => { onHover?.(stop.stopId); if (!selected) marker.openPopup(); });
      marker.on('mouseout',  () => { onHover?.(null); if (!selected) marker.closePopup(); });
      marker.on('click', () => {
        onSelect?.(stop.stopId);
        mapRef.current?.panTo([stop.lat, stop.lng], { animate: true, duration: 0.5 });
        marker.openPopup();
      });
      marker.addTo(layerRef.current);
      // Re-open popup when re-rendered with an active selection
      if (selected === stop.stopId) {
        setTimeout(() => { if (mapRef.current) marker.openPopup(); }, 0);
      }
    });

    // Day panel: per-day route line + transit legs
    if (isDayPanel && visibleStops.length >= 2) {
      L.polyline(visibleStops.map(s => [s.lat, s.lng]), {
        color: accentColor, weight: 2.5, opacity: 0.65, dashArray: '1 8', lineCap: 'round',
      }).addTo(layerRef.current);

      asArray(txLegs).forEach(leg => {
        const fromC = coordsFrom(leg.fromCoords);
        const toC   = coordsFrom(leg.toCoords);
        if (!fromC || !toC) return;
        const legLine = L.polyline([[fromC.lat, fromC.lng], [toC.lat, toC.lng]], {
          color: accentColor, weight: 2, opacity: 0.45, dashArray: '4 6',
        });
        if (leg.travelTime || leg.directionsUrl) {
          legLine.bindPopup(
            `<div class="mp-inner">` +
            (leg.travelTime ? `<div class="mp-name">${sanitizeText(leg.travelTime)}</div>` : '') +
            (leg.directionsUrl ? `<div class="mp-detail"><a href="${sanitizeText(leg.directionsUrl)}" target="_blank" rel="noopener noreferrer">Directions ↗</a></div>` : '') +
            '</div>',
            { className: 'marco-popup' }
          );
        }
        legLine.on('mouseover', () => legLine.setStyle({ weight: 4, opacity: 0.9 }));
        legLine.on('mouseout',  () => legLine.setStyle({ weight: 2, opacity: 0.45 }));
        legLine.addTo(layerRef.current);
      });
    }

    // Overview: faint continuous route across all days
    if (!isDayPanel && visibleStops.length >= 2) {
      L.polyline(visibleStops.map(s => [s.lat, s.lng]), {
        color: accentColor, weight: 2, opacity: 0.4, dashArray: '2 9', lineCap: 'round',
      }).addTo(layerRef.current);
    }

    if (!noFit && !userPannedRef.current && visibleStops.length > 0) {
      fitToVisible(L, visibleStops, isDayPanel, true);
    }

    requestAnimationFrame(() => mapRef.current?.invalidateSize());
  }, [getVisibleStops, fitToVisible]);

  // Full re-render when panel/day/stops/theme change; reset pan guard
  useEffect(() => {
    if (!mapRef.current || !layerRef.current) return;
    const { stops: s, panel: p, activeDay: d, isDark: dk, hoverStop: h, selectedStop: sel, onHoverStop: onH, onSelectStop: onSel, transitLegs: tl } = latestRef.current;
    if (!s.length) return;
    userPannedRef.current = false;
    import('leaflet').then(({ default: L }) => {
      renderMarkers(L, s, p, d, dk, h, sel, onH, onSel, false, tl);
    });
  }, [stops, panel, activeDay, isDark, renderMarkers]);

  // Restyle markers when hover/selection changes — no refit, no pan guard reset
  useEffect(() => {
    if (!mapRef.current || !layerRef.current) return;
    const { stops: s, panel: p, activeDay: d, isDark: dk, onHoverStop: onH, onSelectStop: onSel, transitLegs: tl } = latestRef.current;
    if (!s.length) return;
    import('leaflet').then(({ default: L }) => {
      renderMarkers(L, s, p, d, dk, hoverStop, selectedStop, onH, onSel, true, tl);
      if (selectedStop) {
        const target = s.find(st => st.stopId === selectedStop);
        if (target) mapRef.current?.panTo([target.lat, target.lng], { animate: true, duration: 0.5 });
      }
    });
  }, [hoverStop, selectedStop, renderMarkers]);

  // Stop tour and reset pan guard when day or panel changes
  const stopTour = useCallback(() => {
    if (tourTimerRef.current) { clearTimeout(tourTimerRef.current); tourTimerRef.current = null; }
    setPlaying(false);
    const { stops: s, activeDay: d } = latestRef.current;
    if (!mapRef.current || !s.length) return;
    import('leaflet').then(({ default: L }) => {
      const dayStops = s.filter(st => String(st.dayNum) === String(d));
      if (dayStops.length > 0) fitToVisible(L, dayStops, true, true);
    });
  }, [fitToVisible]);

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
    userPannedRef.current = false;

    let idx = 0;
    const step = () => {
      if (idx >= dayStops.length) { stopTour(); return; }
      const stop = dayStops[idx];
      // Move camera first; open popup only after it settles (avoids Leaflet _leaflet_pos error)
      mapRef.current?.flyTo([stop.lat, stop.lng], 15, { duration: 1.0, animate: true });
      tourTimerRef.current = setTimeout(() => {
        onSel?.(stop.stopId); // triggers renderMarkers which re-opens the popup safely
        tourTimerRef.current = setTimeout(() => { idx++; step(); }, 750);
      }, 1150);
    };
    step();
  }, [stopTour]);

  const recenter = useCallback(() => {
    const { stops: s, panel: p, activeDay: d } = latestRef.current;
    if (!mapRef.current || !s.length) return;
    const isDayP = p === 'days';
    const visible = isDayP ? s.filter(st => String(st.dayNum) === String(d)) : s;
    import('leaflet').then(({ default: L }) => fitToVisible(L, visible, isDayP, true));
    userPannedRef.current = false;
  }, [fitToVisible]);

  const hasStops   = stops.length > 0;
  const isDayPanel = panel === 'days';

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
        {/* Loading / finding-locations overlay */}
        {!hasStops && (() => {
          const { done, total } = geocodingProgress;
          const pct = total > 0 ? Math.round((done / total) * 100) : 0;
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
                {total > 0 ? `Finding locations… ${pct}%` : 'Finding locations…'}
              </div>
              {total > 0 && (
                <div style={{ width: 120, height: 3, borderRadius: 999, background: isDark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.08)', overflow: 'hidden' }}>
                  <div style={{ height: '100%', width: `${pct}%`, borderRadius: 999, background: isDark ? '#42c0e6' : '#0d6e87', transition: 'width 0.3s ease' }} />
                </div>
              )}
            </div>
          );
        })()}

        {/* Empty state for day panel with no mapped stops */}
        {hasStops && isDayPanel && stops.filter(s => String(s.dayNum) === String(activeDay)).length === 0 && (
          <div style={{
            position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center',
            zIndex: 500, pointerEvents: 'none',
            fontSize: 12, color: isDark ? 'rgba(255,255,255,0.38)' : 'rgba(0,0,0,0.3)', fontWeight: 600,
          }}>
            No mapped locations for this day
          </div>
        )}

        <div ref={containerRef} style={{ width: '100%', height: '100%' }} />

        {/* Play day tour button — only in Day panel */}
        {hasStops && isDayPanel && (
          <div style={{ position: 'absolute', top: 10, left: 12, zIndex: 800 }}>
            <button
              onClick={playing ? stopTour : startTour}
              style={{
                ...btnBase,
                display: 'flex', alignItems: 'center', gap: 5,
                padding: '5px 12px', borderRadius: 20, fontSize: 11.5, fontWeight: 600,
                border: `1px solid ${playing
                  ? (isDark ? '#42c0e6' : '#0d6e87')
                  : (isDark ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.12)')}`,
                background: playing
                  ? (isDark ? 'rgba(66,192,230,0.15)' : 'rgba(13,110,135,0.1)')
                  : btnBase.background,
                color: playing ? (isDark ? '#42c0e6' : '#0d6e87') : btnBase.color,
              }}
            >
              {playing ? '■ Stop tour' : '▶ Play day tour'}
            </button>
          </div>
        )}

        {/* Expand / collapse fullscreen */}
        <div style={{ position: 'absolute', top: 10, right: 10, zIndex: 800 }}>
          <button
            onClick={() => setExpanded(e => !e)}
            title={expanded ? 'Close fullscreen' : 'Expand map'}
            style={{ ...btnBase, width: 30, height: 30, borderRadius: 8, fontSize: 13, display: 'flex', alignItems: 'center', justifyContent: 'center', border: `1px solid ${isDark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.1)'}` }}
          >
            {expanded ? '✕' : '⛶'}
          </button>
        </div>

        {/* Recenter button — sits above the Leaflet zoom controls */}
        {hasStops && (
          <div style={{ position: 'absolute', bottom: 100, right: 10, zIndex: 800 }}>
            <button
              onClick={recenter}
              title="Recenter to visible stops"
              style={{ ...btnBase, width: 34, height: 34, borderRadius: 8, fontSize: 16, display: 'flex', alignItems: 'center', justifyContent: 'center', border: `1px solid ${isDark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.1)'}` }}
            >
              ⊕
            </button>
          </div>
        )}

        {/* Legend + unmapped note */}
        {hasStops && (
          <div style={{
            position: 'absolute', bottom: 40, left: 12, zIndex: 800,
            background: isDark ? 'rgba(20,26,38,0.92)' : 'rgba(255,253,250,0.92)',
            border: `1px solid ${isDark ? 'rgba(255,255,255,0.08)' : 'rgba(74,62,48,0.11)'}`,
            borderRadius: 10, padding: '5px 10px', fontSize: 11,
            backdropFilter: 'blur(8px)',
            display: 'flex', flexWrap: 'wrap', gap: 10, maxWidth: 300,
            color: isDark ? 'rgba(255,255,255,0.65)' : 'rgba(36,31,25,0.65)',
          }}>
            {[['#0d6e87','Flights'],['#a9712f','Stay'],['#2c7a55','Explore']].map(([c, l]) => (
              <span key={l} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                <span style={{ width: 8, height: 8, borderRadius: '50%', background: c, display: 'inline-block' }} />
                {l}
              </span>
            ))}
            {unmappedStops.length > 0 && (
              <span style={{ color: isDark ? 'rgba(255,255,255,0.38)' : 'rgba(36,31,25,0.38)' }}>
                · {unmappedStops.length} stop{unmappedStops.length !== 1 ? 's' : ''} couldn't be located
              </span>
            )}
          </div>
        )}
      </div>
    </>
  );
}
