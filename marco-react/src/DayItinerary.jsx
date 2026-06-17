import { useState, useEffect, useRef } from 'react';

/**
 * Interactive day-by-day itinerary — collapsible accordion (Epic 3).
 *
 * Renders the backend's final_plan.itinerary (a list of day objects with timed
 * items) as an accordion: only the active day's timeline is expanded by default;
 * other days collapse to a high-level summary row (title + stop count) to reduce
 * cognitive overload. Expanding a day fires onDayChange (map reframes to that
 * day); clicking a place row fires onSelectItem (map highlights that pin).
 */

const TYPE_META = {
  flight:   { emoji: '✈️', color: '#60a5fa', place: false },
  checkin:  { emoji: '🏨', color: '#f59e0b', place: true },
  checkout: { emoji: '🛄', color: '#f59e0b', place: true },
  activity: { emoji: '🎯', color: '#10b981', place: true },
  event:    { emoji: '🎫', color: '#ec4899', place: true },   // live events (Ticketmaster/DB)
  meal:     { emoji: '🍽️', color: '#ef4444', place: false },
  free:     { emoji: '🌿', color: '#8b5cf6', place: false },
};

function TimelineItem({ item, idx, last, t, dark, onSelectItem }) {
  const meta = TYPE_META[item.type] || TYPE_META.free;
  const clickable = meta.place && onSelectItem;
  return (
    <div
      onClick={clickable ? () => onSelectItem(item) : undefined}
      style={{
        display: 'flex', gap: 12, alignItems: 'flex-start',
        padding: '10px 10px', borderRadius: 10,
        cursor: clickable ? 'pointer' : 'default', transition: 'background 0.15s',
      }}
      onMouseEnter={e => { if (clickable) e.currentTarget.style.background = dark ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.04)'; }}
      onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; }}
    >
      <div style={{ width: 48, flexShrink: 0, textAlign: 'right', fontSize: 12, fontWeight: 700, color: t.text, paddingTop: 2 }}>
        {item.time}
      </div>
      <div style={{ flexShrink: 0, position: 'relative', display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
        <div style={{
          width: 28, height: 28, borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center',
          fontSize: 14, background: `${meta.color}22`, border: `1.5px solid ${meta.color}`,
        }}>{meta.emoji}</div>
        {!last && <div style={{ width: 2, flex: 1, minHeight: 18, background: t.border, marginTop: 2 }} />}
      </div>
      <div style={{ flex: 1, paddingBottom: 6 }}>
        <div style={{ fontSize: 14, fontWeight: 600, color: t.text, display: 'flex', alignItems: 'center', gap: 8 }}>
          {item.title}
          {clickable && <span style={{ fontSize: 10, color: t.accent, fontWeight: 700 }}>· map</span>}
        </div>
        {item.detail && <div style={{ fontSize: 12, color: t.muted, marginTop: 2 }}>{item.detail}</div>}
        {item.transit && (
          <div style={{ fontSize: 11, color: meta.color, marginTop: 3, fontWeight: 600 }}>🚇 {item.transit}</div>
        )}
      </div>
    </div>
  );
}

export default function DayItinerary({ itinerary = [], t, dark, onSelectItem, onDayChange }) {
  const [openDay, setOpenDay] = useState(itinerary[0]?.day ?? 1);
  const onDayChangeRef = useRef(onDayChange);
  useEffect(() => { onDayChangeRef.current = onDayChange; }, [onDayChange]);

  const dayNumbers = itinerary.map(d => d.day);
  const activeDay = dayNumbers.includes(openDay) ? openDay : (itinerary[0]?.day ?? 1);

  // Keep the map in sync with whichever day is currently expanded.
  useEffect(() => {
    if (itinerary.length) onDayChangeRef.current?.(activeDay);
  }, [itinerary, activeDay]);

  if (!itinerary.length) return null;

  const toggleDay = (day) => {
    const next = day === activeDay ? null : day;       // accordion: collapse if re-clicked
    setOpenDay(next);
    if (next != null) onDayChange?.(next);
  };

  return (
    <div className="glass fade-up" style={{
      padding: 20, borderRadius: 16, border: `1px solid ${t.border}`, marginBottom: 24,
      background: dark ? 'rgba(255,255,255,0.02)' : 'rgba(0,0,0,0.015)',
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14 }}>
        <span style={{ fontSize: 18 }}>🗓️</span>
        <h3 style={{ fontSize: 18, fontWeight: 700, color: t.text, margin: 0 }}>Day-by-Day Plan</h3>
        <span style={{ marginLeft: 'auto', fontSize: 11, color: t.muted }}>tap a day to expand · tap a stop for the map →</span>
      </div>

      {/* Accordion — only the active day's timeline is expanded */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {itinerary.map(d => {
          const open = d.day === activeDay;
          const placeCount = (d.items || []).filter(it => (TYPE_META[it.type] || {}).place).length;
          return (
            <div key={d.day} style={{ border: `1px solid ${t.border}`, borderRadius: 12, overflow: 'hidden',
                                       background: open ? (dark ? 'rgba(255,255,255,0.02)' : 'rgba(0,0,0,0.01)') : 'transparent' }}>
              {/* Day header / summary (the collapsed high-level view) */}
              <button
                onClick={() => toggleDay(d.day)}
                aria-expanded={open}
                style={{
                  width: '100%', display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer',
                  padding: '12px 14px', border: 'none', background: 'transparent', textAlign: 'left',
                  fontFamily: 'inherit',
                }}
              >
                <span style={{
                  width: 26, height: 26, borderRadius: '50%', flexShrink: 0, fontSize: 12, fontWeight: 800,
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  background: open ? t.accent : (dark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.05)'),
                  color: open ? '#fff' : t.muted,
                }}>{d.day}</span>
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span style={{ display: 'block', fontSize: 13.5, fontWeight: 700, color: t.text, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {d.title}
                  </span>
                  {!open && (
                    <span style={{ fontSize: 11.5, color: t.muted }}>
                      {(d.items || []).length} stop{(d.items || []).length === 1 ? '' : 's'}
                      {placeCount ? ` · ${placeCount} on map` : ''}
                    </span>
                  )}
                </span>
                <span style={{ fontSize: 12, color: t.muted, transform: open ? 'rotate(180deg)' : 'none', transition: 'transform 0.2s' }}>▾</span>
              </button>

              {/* Expanded timeline */}
              {open && (
                <div className="fade-up" style={{ padding: '0 12px 12px' }}>
                  {(d.items || []).map((item, idx) => (
                    <TimelineItem
                      key={idx}
                      item={item}
                      idx={idx}
                      last={idx === d.items.length - 1}
                      t={t}
                      dark={dark}
                      onSelectItem={onSelectItem}
                    />
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
