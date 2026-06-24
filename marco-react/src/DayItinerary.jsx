import { useRef, useEffect } from 'react';

const ICON_PATHS = {
  plane:    '<path d="M17.8 19.2 16 11l3.5-3.5C21 6 21.5 4 21 3c-1-.5-3 0-4.5 1.5L13 8 4.8 6.2c-.5-.1-.9.2-1.1.6L3 8l6 5.8L7 17l-3-1-1.5 1.5L6 20l2.5 3.5L10 22l-1-3 3.2-2 5.8 6 1.2-.7c.4-.2.7-.6.6-1.1z"/>',
  bed:      '<path d="M2 4v16"/><path d="M2 8h18a2 2 0 0 1 2 2v10"/><path d="M2 17h20"/><path d="M6 8v9"/>',
  pin:      '<path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="3"/>',
  sparkle:  '<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3Z"/>',
  utensils: '<path d="M3 2v7c0 1.1.9 2 2 2a2 2 0 0 0 2-2V2M5 2v20M16 11V2a3 3 0 0 0-3 3v7a2 2 0 0 0 2 2h1v6"/>',
};

const TYPE_META = {
  flight:   { iconKey: 'plane',    color: '#0d6e87', isPlace: false },
  checkin:  { iconKey: 'bed',      color: '#a9712f', isPlace: true  },
  checkout: { iconKey: 'bed',      color: '#a9712f', isPlace: true  },
  activity: { iconKey: 'pin',      color: '#2c7a55', isPlace: true  },
  event:    { iconKey: 'sparkle',  color: '#7a4fb0', isPlace: true  },
  meal:     { iconKey: 'utensils', color: '#b04a30', isPlace: true  },
  free:     { iconKey: 'pin',      color: '#2c7a55', isPlace: false },
};

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function makeStopId(dayNum, idx) {
  return `d${String(dayNum)}_i${idx}`;
}

const _CAL_MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

export default function DayItinerary({
  itinerary = [], t, dark,
  startMs,
  activeDay: activeDayProp,
  onDayChange,
  onHoverStop, onSelectStop,
  hoverStop, selectedStop,
  playing = false,
  onPlayTour,
  mappedStops = null,
}) {
  // When the map reports which stops it actually pinned, only those rows are
  // clickable — otherwise a stop that failed to geocode looks clickable but
  // does nothing. null = not reported yet → allow clicks (optimistic).
  const mappedSet = mappedStops ? new Set(mappedStops) : null;
  const days = asArray(itinerary);
  const firstDay = days[0]?.day ?? 1;
  const activeDay = activeDayProp != null ? activeDayProp : firstDay;
  const currentDayData = days.find(d => String(d.day) === String(activeDay)) || days[0];
  const currentItems = asArray(currentDayData?.items);

  const onDayChangeRef = useRef(onDayChange);
  useEffect(() => { onDayChangeRef.current = onDayChange; }, [onDayChange]);

  useEffect(() => {
    if (activeDayProp == null && days.length) onDayChangeRef.current?.(activeDay);
  }, [activeDayProp, days, activeDay]);

  if (!days.length) return null;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>

      {/* Day tabs */}
      <div style={{ display: 'flex', gap: 6, overflowX: 'auto', padding: '0 0 12px', flexShrink: 0, scrollbarWidth: 'none' }}>
        {days.map(d => {
          const active = String(d.day) === String(activeDay);
          const tabDate = startMs ? new Date(startMs + (d.day - 1) * 86400000) : null;
          const tabLabel = tabDate
            ? `Day ${d.day} · ${_CAL_MONTHS[tabDate.getMonth()]} ${tabDate.getDate()}`
            : `Day ${d.day}`;
          return (
            <button
              key={d.day}
              onClick={() => onDayChange?.(d.day)}
              style={{
                padding: '6px 16px', borderRadius: 999, cursor: 'pointer',
                fontFamily: 'inherit', flexShrink: 0, whiteSpace: 'nowrap',
                fontSize: 12.5, fontWeight: active ? 700 : 500,
                color: active ? '#fff' : t.muted,
                background: active ? t.accent : 'transparent',
                border: `1.5px solid ${active ? t.accent : t.border}`,
                transition: 'all 0.15s',
              }}
            >
              {tabLabel}
            </button>
          );
        })}
      </div>

      {/* Active day title + play tour button */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14, flexShrink: 0 }}>
        {currentDayData?.title && (
          <div style={{
            flex: 1, fontSize: 19, fontWeight: 600, letterSpacing: '-0.01em',
            fontFamily: "'Newsreader', Georgia, serif",
            color: t.text, lineHeight: 1.3,
          }}>
            {currentDayData.title}
          </div>
        )}
        {onPlayTour && (
          <button
            onClick={onPlayTour}
            style={{
              flexShrink: 0, display: 'flex', alignItems: 'center', gap: 5,
              padding: '5px 13px', borderRadius: 999, cursor: 'pointer',
              fontFamily: 'inherit', fontSize: 12, fontWeight: 600,
              color: playing ? t.accent : t.text,
              background: 'transparent',
              border: `1.5px solid ${playing ? t.accent : t.border}`,
              transition: 'all 0.15s',
            }}
          >
            {playing ? '■ Stop tour' : '▷ Play day tour'}
          </button>
        )}
      </div>

      {/* Timeline */}
      <div style={{ flex: 1, overflowY: 'auto' }}>
        {currentItems.map((item, idx) => {
          const meta = TYPE_META[item.type] || TYPE_META.free;
          const stopId = makeStopId(activeDay, idx);
          const isLast = idx === (currentItems.length - 1);
          // Clickable only if it's a place AND (the map hasn't reported yet OR it
          // actually pinned this stop) — prevents dead clicks on un-geocoded rows.
          const clickable = meta.isPlace && (mappedSet === null || mappedSet.has(stopId));
          const highlighted = hoverStop === stopId || selectedStop === stopId;
          const color = meta.color;

          const isFlight = item.type === 'flight';
          return (
            <div
              key={stopId}
              style={{
                display: 'flex', alignItems: 'flex-start',
                cursor: clickable ? 'pointer' : 'default',
                borderRadius: isFlight ? 10 : 0,
                background: isFlight ? (dark ? 'rgba(13,110,135,0.08)' : 'rgba(13,110,135,0.05)') : 'transparent',
                padding: isFlight ? '8px 8px 8px 0' : '0',
                marginBottom: isFlight ? 4 : 0,
              }}
              onMouseEnter={() => clickable && onHoverStop?.(stopId)}
              onMouseLeave={() => clickable && onHoverStop?.(null)}
              onClick={() => clickable && onSelectStop?.(stopId)}
            >
              {/* Time */}
              <div style={{
                width: 52, flexShrink: 0, textAlign: 'right', paddingRight: 12, paddingTop: 8,
                fontSize: 11.5, fontWeight: 700,
                color: highlighted ? t.accent : t.muted,
                lineHeight: 1, transition: 'color 0.15s',
              }}>
                {item.time}
              </div>

              {/* Node + connector */}
              <div style={{ flexShrink: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', width: 30 }}>
                <div style={{
                  width: 30, height: 30, borderRadius: '50%',
                  background: color,
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  flexShrink: 0, transition: 'all 0.15s',
                  boxShadow: highlighted ? `0 0 0 4px ${color}33` : 'none',
                  transform: highlighted ? 'scale(1.1)' : 'scale(1)',
                }}>
                  {/* SVG icon path is hardcoded, not user data. */}
                  <svg width={13} height={13} viewBox="0 0 24 24" fill="none"
                    stroke="#fff"
                    strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
                    dangerouslySetInnerHTML={{ __html: ICON_PATHS[meta.iconKey] }}
                  />
                </div>
                {!isLast && (
                  <div style={{ width: 2, flex: 1, minHeight: 20, background: t.border, marginTop: 2 }} />
                )}
              </div>

              {/* Content */}
              <div style={{ flex: 1, paddingLeft: 10, paddingTop: 6, paddingBottom: isLast ? 0 : 14 }}>
                <div style={{
                  fontSize: 14, fontWeight: 600,
                  color: highlighted ? t.accent : t.text,
                  display: 'flex', alignItems: 'center', gap: 6,
                  transition: 'color 0.15s',
                }}>
                  {item.title}
                  {clickable && (
                    <span style={{ fontSize: 10, color: t.accent, opacity: highlighted ? 1 : 0.55, fontWeight: 700 }}>
                      · map
                    </span>
                  )}
                </div>
                {item.detail && (
                  <div style={{ fontSize: 12, color: t.muted, marginTop: 2, lineHeight: 1.5 }}>
                    {item.detail}
                  </div>
                )}
                {item.transit && (
                  <div style={{ fontSize: 11, color: meta.color, marginTop: 3, fontWeight: 600 }}>
                    {item.transit}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
