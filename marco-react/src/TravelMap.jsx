import { useEffect, useRef, useState, useCallback } from 'react';
import 'leaflet/dist/leaflet.css';

const NOMINATIM = 'https://nominatim.openstreetmap.org/search';

const PIN = {
  destination: { color: '#8b5cf6', emoji: '📍', label: 'Destination' },
  hotel:       { color: '#f59e0b', emoji: '🏨', label: 'Hotel' },
  activity:    { color: '#10b981', emoji: '🎯', label: 'Attraction' },
  airport:     { color: '#60a5fa', emoji: '✈️', label: 'Airport' },
};

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function geocode(q) {
  try {
    const r = await fetch(
      `${NOMINATIM}?q=${encodeURIComponent(q)}&format=json&limit=1&accept-language=en`,
      { headers: { 'User-Agent': 'Marco-Travel-Planner/1.0' } }
    );
    const d = await r.json();
    if (d?.length) return { lat: parseFloat(d[0].lat), lng: parseFloat(d[0].lon) };
  } catch {}
  return null;
}

function makeIcon(L, type, active = false) {
  const { color, emoji } = PIN[type];
  const size = active ? 44 : 36;
  return L.divIcon({
    className: '',
    html: `<div style="
      width:${size}px;height:${size}px;border-radius:50%;
      background:${color};
      display:flex;align-items:center;justify-content:center;
      font-size:${active ? 20 : 16}px;
      box-shadow:0 3px 12px rgba(0,0,0,0.5);
      border:3px solid rgba(255,255,255,${active ? 0.95 : 0.7});
      cursor:pointer;
      transition:all 0.2s;
    ">${emoji}</div>`,
    iconSize: [size, size],
    iconAnchor: [size / 2, size / 2],
    popupAnchor: [0, -(size / 2 + 4)],
  });
}

export default function TravelMap({ hotels = [], activities = [], coords, destinationCity, originAirport, isDark = true }) {
  const containerRef = useRef(null);
  const mapRef = useRef(null);
  const markersRef = useRef({});
  const [pins, setPins] = useState([]);
  const [activePin, setActivePin] = useState(null);
  const [loading, setLoading] = useState(true);
  const [geocoded, setGeocoded] = useState(0);
  const totalRef = useRef(0);

  // ── geocode all places ────────────────────────────────────────────────────
  useEffect(() => {
    if (!coords) return;
    let cancelled = false;

    const run = async () => {
      setLoading(true);
      setGeocoded(0);
      const result = [];

      // city centre (always available)
      result.push({ id: 'dest', type: 'destination', lat: coords.lat, lng: coords.lng, name: destinationCity || 'Destination', sub: 'City Centre' });

      const tasks = [];
      if (originAirport) tasks.push({ kind: 'airport', query: `${originAirport} international airport`, id: 'airport', name: `${originAirport} Airport`, sub: 'Departure Airport' });
      hotels.forEach((h, i) => tasks.push({ kind: 'hotel', query: `${h.name}, ${destinationCity}`, id: `h${i}`, name: h.name, sub: [h.stars ? '⭐'.repeat(Math.min(h.stars, 5)) : '', h.price_per_night ? `$${h.price_per_night}/night` : ''].filter(Boolean).join(' · ') }));
      activities.forEach((a, i) => tasks.push({ kind: 'activity', query: `${a.name}, ${destinationCity}`, id: `a${i}`, name: a.name, sub: [a.category, a.price != null ? (a.price === 0 ? 'Free' : `$${a.price}`) : ''].filter(Boolean).join(' · ') }));

      totalRef.current = tasks.length;

      for (const t of tasks) {
        if (cancelled) break;
        await sleep(200);
        const geo = await geocode(t.query);
        if (!cancelled) setGeocoded(n => n + 1);
        if (geo && !cancelled) {
          result.push({ id: t.id, type: t.kind, lat: geo.lat, lng: geo.lng, name: t.name, sub: t.sub });
        }
      }

      if (!cancelled) {
        setPins(result);
        setLoading(false);
      }
    };

    run();
    return () => { cancelled = true; };
  }, [coords, hotels, activities, destinationCity, originAirport]);

  // ── init Leaflet ──────────────────────────────────────────────────────────
  useEffect(() => {
    if (!coords || !containerRef.current || mapRef.current) return;

    import('leaflet').then(({ default: L }) => {
      const tile = isDark
        ? 'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png'
        : 'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png';

      const map = L.map(containerRef.current, {
        center: [coords.lat, coords.lng],
        zoom: 13,
        zoomControl: false,
        attributionControl: false,
      });
      L.tileLayer(tile, { maxZoom: 19 }).addTo(map);
      L.control.zoom({ position: 'bottomright' }).addTo(map);
      mapRef.current = map;
    });

    return () => {
      if (mapRef.current) { mapRef.current.remove(); mapRef.current = null; }
    };
  }, [coords, isDark]);

  // ── sync markers ──────────────────────────────────────────────────────────
  useEffect(() => {
    if (!mapRef.current || !pins.length) return;
    let L;
    import('leaflet').then(({ default: _L }) => {
      L = _L;
      Object.values(markersRef.current).forEach(m => m.remove());
      markersRef.current = {};

      pins.forEach(pin => {
        const { color, label } = PIN[pin.type];
        const marker = L.marker([pin.lat, pin.lng], { icon: makeIcon(L, pin.type) })
          .addTo(mapRef.current);

        const tooltip = L.tooltip({
          permanent: false,
          direction: 'top',
          offset: [0, -20],
          className: 'travel-tooltip',
        }).setContent(`
          <div class="tt-inner">
            <div class="tt-head">
              <span class="tt-emoji">${PIN[pin.type].emoji}</span>
              <span class="tt-name">${pin.name}</span>
            </div>
            ${pin.sub ? `<div class="tt-sub">${pin.sub}</div>` : ''}
            <div class="tt-type" style="color:${color}">${label.toUpperCase()}</div>
          </div>
        `);
        marker.bindTooltip(tooltip);

        marker.on('mouseover', () => { setActivePin(pin.id); marker.setIcon(makeIcon(L, pin.type, true)); marker.openTooltip(); });
        marker.on('mouseout', () => { setActivePin(null); marker.setIcon(makeIcon(L, pin.type, false)); });
        marker.on('click', () => { mapRef.current.flyTo([pin.lat, pin.lng], 16, { duration: 1 }); });

        markersRef.current[pin.id] = marker;
      });
    });
  }, [pins]);

  // ── active pin → update icon ──────────────────────────────────────────────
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

  const grouped = [
    { type: 'destination', items: pins.filter(p => p.type === 'destination') },
    { type: 'airport',     items: pins.filter(p => p.type === 'airport') },
    { type: 'hotel',       items: pins.filter(p => p.type === 'hotel') },
    { type: 'activity',    items: pins.filter(p => p.type === 'activity') },
  ].filter(g => g.items.length);

  const progress = totalRef.current > 0 ? Math.round((geocoded / totalRef.current) * 100) : 100;

  return (
    <>
      <style>{`
        .travel-tooltip { background:transparent!important; border:none!important; box-shadow:none!important; }
        .travel-tooltip::before { display:none!important; }
        .tt-inner { background:rgba(255,255,255,0.97); border:1px solid rgba(0,0,0,0.1); border-radius:10px; padding:10px 14px; min-width:140px; backdrop-filter:blur(8px); box-shadow:0 4px 16px rgba(0,0,0,0.12); }
        .tt-head { display:flex; align-items:center; gap:7px; margin-bottom:3px; }
        .tt-emoji { font-size:17px; }
        .tt-name { font-weight:700; font-size:13px; color:#1a1a2e; white-space:nowrap; }
        .tt-sub { font-size:11px; color:rgba(0,0,0,0.5); margin-bottom:4px; }
        .tt-type { font-size:10px; font-weight:700; letter-spacing:0.8px; }
        .leaflet-control-zoom { border:none!important; box-shadow:0 2px 8px rgba(0,0,0,0.15)!important; }
        .leaflet-control-zoom a { background:#fff!important; color:#444!important; border:1px solid rgba(0,0,0,0.1)!important; border-radius:8px!important; margin-bottom:4px!important; font-weight:600!important; }
        .leaflet-control-zoom a:hover { background:#f5f5f5!important; color:#111!important; }
      `}</style>

      <div style={{ display: 'flex', gap: 14, height: '100%', minHeight: 380 }}>

        {/* ── Sidebar ── */}
        <div style={{
          width: 210, flexShrink: 0, overflowY: 'auto',
          display: 'flex', flexDirection: 'column', gap: 16,
          paddingRight: 4,
        }}>
          {loading && totalRef.current > 0 && (
            <div style={{ padding: '0 4px' }}>
              <div style={{ fontSize: 11, color: 'rgba(0,0,0,0.45)', marginBottom: 6 }}>
                Finding locations… {progress}%
              </div>
              <div style={{ height: 3, background: 'rgba(0,0,0,0.08)', borderRadius: 3 }}>
                <div style={{ height: '100%', width: `${progress}%`, background: '#8b5cf6', borderRadius: 3, transition: 'width 0.3s' }} />
              </div>
            </div>
          )}

          {grouped.map(({ type, items }) => {
            const { color, label } = PIN[type];
            return (
              <div key={type}>
                <div style={{ fontSize: 10, fontWeight: 700, letterSpacing: 1, color, marginBottom: 6, paddingLeft: 2, textTransform: 'uppercase' }}>
                  {label}{items.length > 1 ? 's' : ''}
                </div>
                {items.map(pin => (
                  <SidebarItem
                    key={pin.id}
                    pin={pin}
                    active={activePin === pin.id}
                    onHover={setActivePin}
                    onClick={flyTo}
                  />
                ))}
              </div>
            );
          })}
        </div>

        {/* ── Map ── */}
        <div style={{ flex: 1, borderRadius: 14, overflow: 'hidden', position: 'relative', border: '1px solid rgba(255,255,255,0.08)' }}>
          <div ref={containerRef} style={{ width: '100%', height: '100%' }} />

          {/* pin count badge */}
          {!loading && pins.length > 1 && (
            <div style={{
              position: 'absolute', top: 12, left: 12, zIndex: 800,
              background: 'rgba(255,255,255,0.92)', border: '1px solid rgba(0,0,0,0.1)',
              borderRadius: 20, padding: '5px 12px', fontSize: 11, color: 'rgba(0,0,0,0.7)',
              backdropFilter: 'blur(8px)', boxShadow: '0 2px 8px rgba(0,0,0,0.1)', display: 'flex', alignItems: 'center', gap: 6,
            }}>
              {['hotel', 'activity', 'airport'].map(t => {
                const count = pins.filter(p => p.type === t).length;
                if (!count) return null;
                return <span key={t}>{PIN[t].emoji} {count}</span>;
              })}
            </div>
          )}
        </div>
      </div>
    </>
  );
}

function SidebarItem({ pin, active, onHover, onClick }) {
  const { color, emoji } = PIN[pin.type];
  return (
    <div
      onClick={() => onClick(pin)}
      onMouseEnter={() => onHover(pin.id)}
      onMouseLeave={() => onHover(null)}
      style={{
        display: 'flex', alignItems: 'center', gap: 10,
        padding: '7px 10px', borderRadius: 10, cursor: 'pointer', marginBottom: 3,
        background: active ? `${color}18` : 'rgba(0,0,0,0.03)',
        border: `1px solid ${active ? color + '66' : 'rgba(0,0,0,0.07)'}`,
        transition: 'all 0.15s',
      }}
    >
      <div style={{
        width: 28, height: 28, borderRadius: '50%', flexShrink: 0,
        background: color, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 13,
        boxShadow: active ? `0 0 10px ${color}88` : 'none',
        transition: 'box-shadow 0.2s',
      }}>{emoji}</div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 12, fontWeight: 600, color: '#1a1a2e', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {pin.name}
        </div>
        {pin.sub && (
          <div style={{ fontSize: 10, color: 'rgba(0,0,0,0.45)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', marginTop: 1 }}>
            {pin.sub}
          </div>
        )}
      </div>
    </div>
  );
}
