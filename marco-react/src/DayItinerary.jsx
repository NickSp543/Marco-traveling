import { useState, useEffect, useRef } from 'react';

/**
 * Interactive day-by-day itinerary timeline.
 *
 * Renders the backend's final_plan.itinerary (a list of day objects with timed
 * items) as day tabs + a vertical timeline. Clicking a place row calls
 * onSelectItem(item) so the parent can highlight it on the map.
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

export default function DayItinerary({ itinerary = [], t, dark, onSelectItem, onDayChange }) {
  const [activeDay, setActiveDay] = useState(itinerary[0]?.day ?? 1);
  const onDayChangeRef = useRef(onDayChange);

  useEffect(() => {
    onDayChangeRef.current = onDayChange;
  }, [onDayChange]);

  const dayNumbers = itinerary.map(d => d.day);
  const selectedDay = dayNumbers.includes(activeDay) ? activeDay : (itinerary[0]?.day ?? 1);

  useEffect(() => {
    if (itinerary.length) onDayChangeRef.current?.(selectedDay);
  }, [itinerary, selectedDay]);

  const selectDay = (day) => { setActiveDay(day); onDayChange?.(day); };

  if (!itinerary.length) return null;

  const day = itinerary.find(d => d.day === selectedDay) || itinerary[0];

  return (
    <div className="glass fade-up" style={{
      padding: 20, borderRadius: 16, border: `1px solid ${t.border}`, marginBottom: 24,
      background: dark ? 'rgba(255,255,255,0.02)' : 'rgba(0,0,0,0.015)',
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14 }}>
        <span style={{ fontSize: 18 }}>🗓️</span>
        <h3 style={{ fontSize: 18, fontWeight: 700, color: t.text, margin: 0 }}>Day-by-Day Plan</h3>
        <span style={{ marginLeft: 'auto', fontSize: 11, color: t.muted }}>tap a stop to see it on the map →</span>
      </div>

      {/* Day tabs */}
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 16 }}>
        {itinerary.map(d => {
          const on = d.day === selectedDay;
          return (
            <button key={d.day} onClick={() => selectDay(d.day)} style={{
              padding: '6px 14px', borderRadius: 20, border: 'none', cursor: 'pointer',
              fontSize: 12, fontWeight: 700, transition: 'all 0.15s',
              background: on ? t.accent : (dark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.05)'),
              color: on ? '#fff' : t.muted,
            }}>Day {d.day}</button>
          );
        })}
      </div>

      <div style={{ fontSize: 13, fontWeight: 600, color: t.accent, marginBottom: 12 }}>{day.title}</div>

      {/* Timeline */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
        {day.items.map((item, idx) => {
          const meta = TYPE_META[item.type] || TYPE_META.free;
          const clickable = meta.place && onSelectItem;
          return (
            <div
              key={idx}
              onClick={clickable ? () => onSelectItem(item) : undefined}
              style={{
                display: 'flex', gap: 12, alignItems: 'flex-start',
                padding: '10px 10px', borderRadius: 10,
                cursor: clickable ? 'pointer' : 'default',
                transition: 'background 0.15s',
              }}
              onMouseEnter={e => { if (clickable) e.currentTarget.style.background = dark ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.04)'; }}
              onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; }}
            >
              {/* time + connector */}
              <div style={{ width: 48, flexShrink: 0, textAlign: 'right', fontSize: 12, fontWeight: 700, color: t.text, paddingTop: 2 }}>
                {item.time}
              </div>
              <div style={{ flexShrink: 0, position: 'relative', display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
                <div style={{
                  width: 28, height: 28, borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center',
                  fontSize: 14, background: `${meta.color}22`, border: `1.5px solid ${meta.color}`,
                }}>{meta.emoji}</div>
                {idx < day.items.length - 1 && (
                  <div style={{ width: 2, flex: 1, minHeight: 18, background: t.border, marginTop: 2 }} />
                )}
              </div>
              {/* content */}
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
        })}
      </div>
    </div>
  );
}
