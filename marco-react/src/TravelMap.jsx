import { useEffect, useRef, useState, useCallback } from 'react';
import 'leaflet/dist/leaflet.css';
import 'leaflet.markercluster/dist/MarkerCluster.css';
import 'leaflet.markercluster/dist/MarkerCluster.Default.css';
import { sanitizeText } from './sanitize';

const NOMINATIM = 'https://nominatim.openstreetmap.org/search';

const PIN = {
  destination: { color: '#8b5cf6', emoji: '📍', label: 'Destination' },
  hotel:       { color: '#f59e0b', emoji: '🏨', label: 'Hotel' },
  activity:    { color: '#10b981', emoji: '🎯', label: 'Attraction' },
  airport:     { color: '#60a5fa', emoji: '✈️', label: 'Airport' },
};

const FILTERS = [
  { key: 'all',      label: 'All' },
  { key: 'hotel',    label: '🏨 Hotels' },
  { key: 'activity', label: '🎯 Attractions' },
  { key: 'airport',  label: '✈️ Airport' },
];

const TILE_LIGHT = 'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png';
const TILE_DARK  = 'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png';

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function geocode(q) {
  try {
    const r = await fetch(
      `${NOMINATIM}?q=${encodeURIComponent(q)}&format=json&limit=1&accept-language=en`,
      { headers: { 'User-Agent': 'Marco-Travel-Planner/1.0' } }
    );
    const d = await r.json();
    if (d?.length) return { lat: parseFloat(d[0].lat), lng: parseFloat(d[0].lon) };
  } catch {
    return null;
  }
  return null;
}

function makeIcon(L, type, active = false) {
  const { color, emoji } = PIN[type];
  const size = active ? 46 : 36;
  const glow = active
    ? `0 0 0 4px ${color}44, 0 4px 16px rgba(0,0,0,0.3)`
    : '0 3px 10px rgba(0,0,0,0.25)';
  return L.divIcon({
    className: '',
    html: `<div style="width:${size}px;height:${size}px;border-radius:50%;background:${color};display:flex;align-items:center;justify-content:center;font-size:${active ? 22 : 17}px;box-shadow:${glow};border:3px solid #fff;cursor:pointer;transition:all 0.2s;">${emoji}</div>`,
    iconSize: [size, size],
    iconAnchor: [size / 2, size / 2],
    popupAnchor: [0, -(size / 2 + 4)],
  });
}

export default function TravelMap({
  hotels = [], activities = [], coords, destinationCity,
  originAirport, highlightName, isDark = false, focusNames,
}) {
  const containerRef = useRef(null);
  const mapRef       = useRef(null);
  const tileRef      = useRef(null);
  const markersRef   = useRef({});
  const clusterRef   = useRef(null);
  const routeRef     = useRef(null);
  const isDarkRef    = useRef(isDark);

  const [pins,      setPins]      = useState([]);
  const [activePin, setActivePin] = useState(null);
  const [loading,   setLoading]   = useState(true);
  const [geocoded,  setGeocoded]  = useState(0);
  const [filter,    setFilter]    = useState('all');
  const [totalTasks, setTotalTasks] = useState(0);

  const [selfCoords, setSelfCoords] = useState(null);
  const activeCoords = coords || selfCoords;

  useEffect(() => { isDarkRef.current = isDark; }, [isDark]);

  // Client-side geocode fallback when backend didn't supply coordinates
  useEffect(() => {
    if (coords || !destinationCity) return;
    let cancelled = false;
    geocode(destinationCity).then(c => { if (c && !cancelled) setSelfCoords(c); });
    return () => { cancelled = true; };
  }, [coords, destinationCity]);

  // ── geocode all places ─────────────────────────────────────────────────────
  useEffect(() => {
    if (!activeCoords) return;
    let cancelled = false;
    const run = async () => {
      setLoading(true);
      setGeocoded(0);
      const result = [];
      result.push({ id: 'dest', type: 'destination', lat: activeCoords.lat, lng: activeCoords.lng, name: destinationCity || 'Destination', sub: 'City Centre', order: -1 });

      const tasks = [];
      if (originAirport)
        tasks.push({ kind: 'airport', query: `${originAirport} international airport`, id: 'airport', name: `${originAirport} Airport`, sub: 'Departure Airport', order: 999 });
      hotels.forEach((h, i) => tasks.push({
        kind: 'hotel', query: `${h.name}, ${destinationCity}`, id: `h${i}`, name: h.name,
        sub: [h.stars ? '⭐'.repeat(Math.min(h.stars, 5)) : '', h.price_per_night ? `$${h.price_per_night}/night` : ''].filter(Boolean).join(' · '),
        order: 500 + i, meta: h,
      }));
      activities.forEach((a, i) => tasks.push({
        kind: 'activity', query: `${a.name}, ${destinationCity}`, id: `a${i}`, name: a.name,
        sub: [a.category, a.price != null ? (a.price === 0 ? 'Free' : `$${a.price}`) : ''].filter(Boolean).join(' · '),
        order: i, meta: a,
      }));

      setTotalTasks(tasks.length);
      for (const t of tasks) {
        if (cancelled) break;
        await sleep(200);
        const geo = await geocode(t.query);
        if (!cancelled) setGeocoded(n => n + 1);
        if (geo && !cancelled)
          result.push({ id: t.id, type: t.kind, lat: geo.lat, lng: geo.lng, name: t.name, sub: t.sub, order: t.order, meta: t.meta });
      }
      if (!cancelled) { setPins(result); setLoading(false); }
    };
    run();
    return () => { cancelled = true; };
  }, [activeCoords, hotels, activities, destinationCity, originAirport]);

  // ── init Leaflet ───────────────────────────────────────────────────────────
  useEffect(() => {
    if (!activeCoords || !containerRef.current || mapRef.current) return;
    import('leaflet').then(({ default: L }) => {
      const map = L.map(containerRef.current, {
        center: [activeCoords.lat, activeCoords.lng],
        zoom: 13,
        zoomControl: false,
        attributionControl: false,
      });
      tileRef.current = L.tileLayer(isDarkRef.current ? TILE_DARK : TILE_LIGHT, { maxZoom: 19 }).addTo(map);
      L.control.zoom({ position: 'bottomright' }).addTo(map);
      mapRef.current = map;
    });
    return () => {
      if (mapRef.current) { mapRef.current.remove(); mapRef.current = null; tileRef.current = null; }
    };
  }, [activeCoords]);

  // ── swap tile layer when dark mode changes ────────────────────────────────
  useEffect(() => {
    if (!mapRef.current) return;
    import('leaflet').then(({ default: L }) => {
      if (tileRef.current) mapRef.current.removeLayer(tileRef.current);
      tileRef.current = L.tileLayer(isDark ? TILE_DARK : TILE_LIGHT, { maxZoom: 19 }).addTo(mapRef.current);
    });
  }, [isDark]);

  // ── sync markers, route line, fit bounds ──────────────────────────────────
  useEffect(() => {
    if (!mapRef.current || !pins.length) return;
    import('leaflet').then(async ({ default: L }) => {
      await import('leaflet.markercluster');

      if (clusterRef.current) { clusterRef.current.clearLayers(); mapRef.current.removeLayer(clusterRef.current); }
      if (routeRef.current)   mapRef.current.removeLayer(routeRef.current);
      Object.values(markersRef.current).forEach(m => m.remove());
      markersRef.current = {};

      const visiblePins = filter === 'all' ? pins : pins.filter(p => p.type === filter || p.type === 'destination');

      const cluster = L.markerClusterGroup({
        showCoverageOnHover: false,
        maxClusterRadius: 50,
        iconCreateFunction: (c) => L.divIcon({
          html: `<div style="width:38px;height:38px;border-radius:50%;background:#8b5cf6;color:#fff;display:flex;align-items:center;justify-content:center;font-size:13px;font-weight:700;box-shadow:0 3px 10px rgba(139,92,246,0.4);border:3px solid #fff;">${c.getChildCount()}</div>`,
          iconSize: [38, 38], iconAnchor: [19, 19],
        }),
      });
      clusterRef.current = cluster;

      visiblePins.forEach(pin => {
        const { color, label } = PIN[pin.type];
        const marker = L.marker([pin.lat, pin.lng], { icon: makeIcon(L, pin.type) });
        marker.bindTooltip(L.tooltip({
          permanent: false, direction: 'top', offset: [0, -20], className: 'travel-tooltip',
        }).setContent(`
          <div class="tt-inner">
            <div class="tt-head"><span class="tt-emoji">${PIN[pin.type].emoji}</span><span class="tt-name">${sanitizeText(pin.name)}</span></div>
            ${pin.sub ? `<div class="tt-sub">${sanitizeText(pin.sub)}</div>` : ''}
            <div class="tt-type" style="color:${color}">${label.toUpperCase()}</div>
          </div>
        `));
        marker.on('mouseover', () => { setActivePin(pin.id); marker.setIcon(makeIcon(L, pin.type, true)); marker.openTooltip(); });
        marker.on('mouseout',  () => { setActivePin(null);  marker.setIcon(makeIcon(L, pin.type, false)); });
        marker.on('click',     () => { mapRef.current.flyTo([pin.lat, pin.lng], 16, { duration: 1 }); });
        if (pin.type === 'destination' || pin.type === 'airport') {
          marker.addTo(mapRef.current);
        } else {
          cluster.addLayer(marker);
        }
        markersRef.current[pin.id] = marker;
      });
      mapRef.current.addLayer(cluster);

      if (filter === 'all' || filter === 'activity') {
        const actPins = pins.filter(p => p.type === 'activity').sort((a, b) => a.order - b.order);
        if (actPins.length >= 2) {
          const dest = pins.find(p => p.type === 'destination');
          const routePoints = dest
            ? [[dest.lat, dest.lng], ...actPins.map(p => [p.lat, p.lng])]
            : actPins.map(p => [p.lat, p.lng]);
          routeRef.current = L.polyline(routePoints, {
            color: '#8b5cf6', weight: 2.5, opacity: 0.6, dashArray: '8, 8', lineCap: 'round',
          }).addTo(mapRef.current);
        }
      }

      if (visiblePins.length > 1) {
        const bounds = L.latLngBounds(visiblePins.map(p => [p.lat, p.lng]));
        mapRef.current.fitBounds(bounds, { padding: [48, 48], maxZoom: 15 });
      }
    });
  }, [pins, filter]);

  // ── active pin icon ────────────────────────────────────────────────────────
  useEffect(() => {
    if (!mapRef.current) return;
    import('leaflet').then(({ default: L }) => {
      Object.entries(markersRef.current).forEach(([id, m]) => {
        const pin = pins.find(p => p.id === id);
        if (pin) m.setIcon(makeIcon(L, pin.type, id === activePin));
      });
    });
  }, [activePin, pins]);

  const flyTo = useCallback((pin) => {
    setActivePin(pin.id);
    if (mapRef.current) {
      mapRef.current.flyTo([pin.lat, pin.lng], 16, { duration: 1 });
      setTimeout(() => markersRef.current[pin.id]?.openTooltip(), 1100);
    }
  }, []);

  // ── external highlight: single name → map pin ─────────────────────────────
  useEffect(() => {
    if (!highlightName || !pins.length) return;
    const needle = String(highlightName).toLowerCase();
    const pin =
      pins.find(p => p.name && p.name.toLowerCase() === needle) ||
      pins.find(p => p.name && (p.name.toLowerCase().includes(needle) || needle.includes(p.name.toLowerCase())));
    if (pin && mapRef.current) {
      mapRef.current.flyTo([pin.lat, pin.lng], 16, { duration: 1 });
      setTimeout(() => markersRef.current[pin.id]?.openTooltip(), 1100);
    }
  }, [highlightName, pins, flyTo]);

  // ── day focus: zoom to multiple named places ───────────────────────────────
  useEffect(() => {
    if (!focusNames?.length || !pins.length || !mapRef.current) return;
    const targets = [];
    for (const name of focusNames) {
      const needle = name.toLowerCase();
      const match =
        pins.find(p => p.name?.toLowerCase() === needle) ||
        pins.find(p => p.name && (p.name.toLowerCase().includes(needle) || needle.includes(p.name.toLowerCase())));
      if (match && !targets.find(t => t.id === match.id)) targets.push(match);
    }
    if (!targets.length) return;
    import('leaflet').then(({ default: L }) => {
      if (targets.length === 1) {
        mapRef.current.flyTo([targets[0].lat, targets[0].lng], 15, { duration: 0.8 });
      } else {
        const bounds = L.latLngBounds(targets.map(p => [p.lat, p.lng]));
        mapRef.current.fitBounds(bounds, { padding: [60, 60], maxZoom: 15 });
      }
    });
  }, [focusNames, pins]);

  const progress = totalTasks > 0 ? Math.round((geocoded / totalTasks) * 100) : 100;

  const grouped = [
    { type: 'destination', items: pins.filter(p => p.type === 'destination') },
    { type: 'airport',     items: pins.filter(p => p.type === 'airport') },
    { type: 'hotel',       items: pins.filter(p => p.type === 'hotel') },
    { type: 'activity',    items: pins.filter(p => p.type === 'activity') },
  ].filter(g => g.items.length && (filter === 'all' || g.type === filter || g.type === 'destination'));

  const typeCounts = { hotel: 0, activity: 0, airport: 0 };
  pins.forEach(p => { if (typeCounts[p.type] !== undefined) typeCounts[p.type]++; });

  // Dark-mode-aware sidebar tokens
  const sb = isDark
    ? {
        text: 'rgba(255,255,255,0.88)', sub: 'rgba(255,255,255,0.38)',
        bg: 'rgba(255,255,255,0.05)', border: 'rgba(255,255,255,0.09)',
        filterBg: 'rgba(255,255,255,0.08)', filterText: 'rgba(255,255,255,0.48)',
        progressText: 'rgba(255,255,255,0.38)', progressTrack: 'rgba(255,255,255,0.1)',
        badge: 'rgba(14,18,26,0.92)', badgeText: 'rgba(255,255,255,0.7)',
        badgeBorder: 'rgba(255,255,255,0.12)', badgeDivider: 'rgba(255,255,255,0.14)',
        mapBorder: 'rgba(255,255,255,0.1)',
      }
    : {
        text: '#1a1a2e', sub: 'rgba(0,0,0,0.4)',
        bg: 'rgba(0,0,0,0.028)', border: 'rgba(0,0,0,0.07)',
        filterBg: 'rgba(0,0,0,0.06)', filterText: 'rgba(0,0,0,0.52)',
        progressText: 'rgba(0,0,0,0.4)', progressTrack: 'rgba(0,0,0,0.08)',
        badge: 'rgba(255,255,255,0.95)', badgeText: 'rgba(0,0,0,0.65)',
        badgeBorder: 'rgba(0,0,0,0.08)', badgeDivider: 'rgba(0,0,0,0.12)',
        mapBorder: 'rgba(0,0,0,0.1)',
      };

  return (
    <>
      <style>{`
        .travel-tooltip { background:transparent!important;border:none!important;box-shadow:none!important; }
        .travel-tooltip::before { display:none!important; }
        .tt-inner { background:rgba(14,18,28,0.96);border:1px solid rgba(255,255,255,0.12);border-radius:11px;padding:10px 14px;min-width:140px;backdrop-filter:blur(10px);box-shadow:0 6px 24px rgba(0,0,0,0.36); }
        .tt-head { display:flex;align-items:center;gap:7px;margin-bottom:3px; }
        .tt-emoji { font-size:17px; }
        .tt-name { font-weight:700;font-size:13px;color:#f3f4f6;white-space:nowrap; }
        .tt-sub { font-size:11px;color:rgba(255,255,255,0.48);margin-bottom:4px; }
        .tt-type { font-size:10px;font-weight:700;letter-spacing:0.8px; }
        .leaflet-control-zoom { border:none!important;box-shadow:0 2px 8px rgba(0,0,0,0.18)!important; }
        .leaflet-control-zoom a { background:#fff!important;color:#444!important;border:1px solid rgba(0,0,0,0.1)!important;border-radius:8px!important;margin-bottom:4px!important;font-weight:600!important; }
        .leaflet-control-zoom a:hover { background:#f5f5f5!important;color:#111!important; }
        .marker-cluster { background:transparent!important; }
        .marker-cluster div { background:transparent!important; }
      `}</style>

      <div style={{ display: 'flex', gap: 12, height: '100%', minHeight: 320, padding: '12px 14px 12px 12px' }}>

        {/* ── Sidebar ── */}
        <div style={{ width: 195, flexShrink: 0, display: 'flex', flexDirection: 'column', gap: 10, overflow: 'hidden' }}>

          {/* filter chips */}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
            {FILTERS.filter(f => f.key === 'all' || typeCounts[f.key] > 0).map(f => (
              <button key={f.key} onClick={() => setFilter(f.key)} style={{
                padding: '4px 10px', borderRadius: 20, border: 'none', cursor: 'pointer',
                fontSize: 11, fontWeight: 600, transition: 'all 0.15s',
                background: filter === f.key ? '#8b5cf6' : sb.filterBg,
                color: filter === f.key ? '#fff' : sb.filterText,
              }}>{f.label}</button>
            ))}
          </div>

          {/* geocoding progress */}
          {loading && totalTasks > 0 && (
            <div>
              <div style={{ fontSize: 11, color: sb.progressText, marginBottom: 4 }}>Finding locations… {progress}%</div>
              <div style={{ height: 3, background: sb.progressTrack, borderRadius: 3 }}>
                <div style={{ height: '100%', width: `${progress}%`, background: '#8b5cf6', borderRadius: 3, transition: 'width 0.3s' }} />
              </div>
            </div>
          )}

          {/* pin list */}
          <div style={{ flex: 1, overflowY: 'auto', paddingRight: 2, display: 'flex', flexDirection: 'column', gap: 12 }}>
            {grouped.map(({ type, items }) => {
              const { color, label } = PIN[type];
              return (
                <div key={type}>
                  <div style={{ fontSize: 10, fontWeight: 700, letterSpacing: 1, color, marginBottom: 5, paddingLeft: 2, textTransform: 'uppercase' }}>
                    {label}{items.length > 1 ? 's' : ''}
                  </div>
                  {items.map(pin => (
                    <SidebarItem key={pin.id} pin={pin} active={activePin === pin.id} onHover={setActivePin} onClick={flyTo} sb={sb} />
                  ))}
                </div>
              );
            })}
          </div>
        </div>

        {/* ── Map canvas ── */}
        <div style={{ flex: 1, borderRadius: 14, overflow: 'hidden', position: 'relative', border: `1px solid ${sb.mapBorder}`, boxShadow: '0 2px 16px rgba(0,0,0,0.12)' }}>
          <div ref={containerRef} style={{ width: '100%', height: '100%' }} />

          {/* pin count badge */}
          {!loading && pins.length > 1 && (
            <div style={{
              position: 'absolute', top: 12, left: 12, zIndex: 800,
              background: sb.badge, border: `1px solid ${sb.badgeBorder}`,
              borderRadius: 20, padding: '5px 12px', fontSize: 11, color: sb.badgeText,
              backdropFilter: 'blur(10px)', boxShadow: '0 2px 10px rgba(0,0,0,0.15)',
              display: 'flex', alignItems: 'center', gap: 8,
            }}>
              {Object.entries(typeCounts).filter(([, n]) => n > 0).map(([t, n]) => (
                <span key={t}>{PIN[t].emoji} {n}</span>
              ))}
              {pins.filter(p => p.type === 'activity').length >= 2 && (
                <span style={{ borderLeft: `1px solid ${sb.badgeDivider}`, paddingLeft: 8, color: '#8b5cf6', fontWeight: 600 }}>
                  Route ✦
                </span>
              )}
            </div>
          )}
        </div>
      </div>
    </>
  );
}

function SidebarItem({ pin, active, onHover, onClick, sb }) {
  const { color, emoji } = PIN[pin.type];
  return (
    <div
      onClick={() => onClick(pin)}
      onMouseEnter={() => onHover(pin.id)}
      onMouseLeave={() => onHover(null)}
      style={{
        display: 'flex', alignItems: 'center', gap: 9,
        padding: '7px 9px', borderRadius: 10, cursor: 'pointer', marginBottom: 3,
        background: active ? `${color}18` : sb.bg,
        border: `1px solid ${active ? color + '55' : sb.border}`,
        transition: 'all 0.15s',
        boxShadow: active ? `0 2px 8px ${color}22` : 'none',
      }}
    >
      <div style={{
        width: 28, height: 28, borderRadius: '50%', flexShrink: 0, fontSize: 13,
        background: active ? color : `${color}22`,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        transition: 'all 0.2s',
      }}>{emoji}</div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 12, fontWeight: 600, color: sb.text, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {pin.name}
        </div>
        {pin.sub && (
          <div style={{ fontSize: 10, color: sb.sub, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', marginTop: 1 }}>
            {pin.sub}
          </div>
        )}
      </div>
    </div>
  );
}
