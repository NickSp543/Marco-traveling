import React, { useState, useEffect, useRef, useCallback, useReducer, useMemo } from 'react';
import { GoogleOAuthProvider, GoogleLogin } from '@react-oauth/google';
import { Turnstile } from '@marsidev/react-turnstile';
import TravelMap from './TravelMap';
import DayItinerary from './DayItinerary';
import { sanitizeHtml } from './sanitize';

const GOOGLE_CLIENT_ID = "388288217908-4vq5iopigfi4nd0h0lvu4o3c3ksstp6m.apps.googleusercontent.com";

// NOTE (Vector 3 cookie auth): default to `localhost` (not 127.0.0.1) so the API
// origin is SAME-SITE with the Vite dev origin (localhost:5173). That lets the
// SameSite=Lax session cookie ride on cross-origin fetch + EventSource in dev
// without requiring HTTPS. Override with VITE_API_URL in other environments.
const BASE_URL = import.meta.env.VITE_API_URL || "http://localhost:8000";

// Cloudflare Turnstile (Vector 4). When the site key is unset (local dev) the
// widget is not rendered and the backend captcha check is skipped — non-breaking.
const TURNSTILE_SITE_KEY = import.meta.env.VITE_TURNSTILE_SITE_KEY || "";

// --- SVG Icons ---
const Icons = {
  Send: ({ size = 16 }) => <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="22" y1="2" x2="11" y2="13"></line><polygon points="22 2 15 22 11 13 2 9 22 2"></polygon></svg>,
  Pencil: ({ size = 14 }) => <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path></svg>,
  Trash: ({ size = 14 }) => <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>,
  Menu: ({ size = 18 }) => <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="3" y1="12" x2="21" y2="12"></line><line x1="3" y1="6" x2="21" y2="6"></line><line x1="3" y1="18" x2="21" y2="18"></line></svg>,
  More: ({ size = 18 }) => <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="1"></circle><circle cx="12" cy="5" r="1"></circle><circle cx="12" cy="19" r="1"></circle></svg>,
  Expand: ({ size = 16 }) => <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="15 3 21 3 21 9"></polyline><polyline points="9 21 3 21 3 15"></polyline><line x1="21" y1="3" x2="14" y2="10"></line><line x1="3" y1="21" x2="10" y2="14"></line></svg>,
  Collapse: ({ size = 16 }) => <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="4 14 10 14 10 20"></polyline><polyline points="20 10 14 10 14 4"></polyline><line x1="14" y1="10" x2="21" y2="3"></line><line x1="3" y1="21" x2="10" y2="14"></line></svg>,
  Check: ({ size = 16 }) => <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>,
  X: ({ size = 16 }) => <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>,
  Flight: ({ size = 20 }) => <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M17.8 19.2 16 11l3.5-3.5C21 6 21.5 4 21 3c-1-.5-3 0-4.5 1.5L13 8 4.8 6.2c-.5-.1-.9.2-1.1.6L3 8l6 5.8L7 17l-3-1-1.5 1.5L6 20l2.5 3.5L10 22l-1-3 3.2-2 5.8 6l1.2-.7c.4-.2.7-.6.6-1.1z"/></svg>,
  Hotel: ({ size = 20 }) => <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M10 22v-6.57"/><path d="M12 11h.01"/><path d="M12 7h.01"/><path d="M14 15.43V22"/><path d="M15 16a5 5 0 0 0-6 0"/><path d="M16 11h.01"/><path d="M16 7h.01"/><path d="M8 11h.01"/><path d="M8 7h.01"/><rect x="4" y="2" width="16" height="20" rx="2"/></svg>,
  Sun: ({ size = 20 }) => <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>,
  Map: ({ size = 20 }) => <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><polygon points="3 6 9 3 15 6 21 3 21 18 15 21 9 18 3 21"/><line x1="9" y1="3" x2="9" y2="18"/><line x1="15" y1="6" x2="15" y2="21"/></svg>,
};

function renderMarkdown(text) {
  if (!text) return '';
  return text
    .replace(/^### (.+)$/gm, '<h3 class="md-h3">$1</h3>')
    .replace(/^## (.+)$/gm,  '<h2 class="md-h2">$1</h2>')
    .replace(/^# (.+)$/gm,   '<h1 class="md-h1">$1</h1>')
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\*(.+?)\*/g,    '<em>$1</em>')
    .replace(/^[*-] (.+)$/gm,'<li>$1</li>')
    .replace(/(<li>.*<\/li>\n?)+/g, s => `<ul class="md-ul">${s}</ul>`)
    .replace(/\n\n/g, '</p><p class="md-p">')
    .replace(/^(?!<[hul])(.+)$/gm, '<p class="md-p">$1</p>')
    .replace(/<p class="md-p"><\/p>/g, '');
}

// A full plan answer is long and structured ("# Section 1 …"). In the chat we
// show a one-line summary with a toggle, so the conversation stays readable —
// the rich detail lives in the day-by-day timeline + component cards below.
function planSummary(text) {
  const dest = text.match(/Destination:\s*([^\n,]+)/i)?.[1]?.trim();
  const dur  = text.match(/Duration:\s*([^\n]+)/i)?.[1]?.trim();
  const budget = text.match(/(?:Total budget|Budget):\s*([^\n]+)/i)?.[1]?.trim();
  const bits = [dest, dur, budget].filter(Boolean);
  return bits.length ? bits.join(' · ') : 'Your trip plan is ready.';
}

function moneyValue(value) {
  if (value == null) return 0;
  const parsed = Number(String(value).replace(/[^0-9.-]/g, ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

function getBudgetBreakdown(finalPlan = {}, tripContext = {}) {
  const trips = finalPlan.trips || finalPlan.flights || [];
  const hotels = finalPlan.hotels || [];
  const activities = finalPlan.activities || [];
  const summary = finalPlan.trip_summary || {};
  const costSummary = finalPlan.cost_summary || {};
  const days = moneyValue(tripContext.duration_days ?? summary.duration_days);
  const nights = Math.max(days - 1, 1);

  const flightCost = moneyValue(costSummary.flight_cost)
    || trips.reduce((sum, trip) => sum + moneyValue(trip.price ?? trip.flight_price ?? trip.amount), 0);
  const hotelCost = moneyValue(costSummary.hotel_total)
    || hotels.reduce((sum, hotel) => {
      const total = moneyValue(hotel.total_price ?? hotel.price_total);
      if (total) return sum + total;
      return sum + (moneyValue(hotel.price_per_night ?? hotel.price) * nights);
    }, 0);
  const activitiesCost = moneyValue(costSummary.activities_total)
    || activities.reduce((sum, activity) => sum + moneyValue(activity.price ?? activity.cost), 0);
  const total = moneyValue(costSummary.estimated_total ?? costSummary.total_cost ?? costSummary.total)
    || flightCost + hotelCost + activitiesCost;
  const budget = moneyValue(tripContext.total_budget ?? summary.total_budget);

  return {
    trips,
    hotels,
    activities,
    days,
    nights,
    flightCost,
    hotelCost,
    activitiesCost,
    total,
    budget,
    overBudget: Boolean(budget && total > budget),
    overage: budget && total > budget ? total - budget : 0,
  };
}

function firstPresent(...values) {
  return values.find(value => value != null && String(value).trim()) || '';
}

function getFlightRoute(trip = {}, finalPlan = {}, tripContext = {}) {
  const summary = finalPlan.trip_summary || {};
  const origin = firstPresent(
    trip.departure_airport,
    trip.origin_airport,
    trip.origin,
    trip.from,
    tripContext.origin_airport,
    summary.origin_airport,
    summary.origin,
  );
  const destination = firstPresent(
    trip.destination_airport,
    trip.arrival_airport,
    trip.destination,
    trip.to,
    tripContext.destination_city,
    summary.destination_city,
    summary.destination,
  );

  return {
    origin: origin || 'Origin',
    destination: destination || 'Destination',
  };
}

const MemoizedMessage = React.memo(({ msg }) => {
  const isBigPlan = msg.role === 'assistant' &&
    (/^#\s*Section\s*1/m.test(msg.content) || msg.content.length > 700);
  // Progressive disclosure (Epic 3): raw JSON / tool dumps are collapsed behind a
  // <details> so the conversation isn't flooded with technical noise.
  const isTechnical = msg.role === 'assistant' &&
    /^\s*[[{]/.test(msg.content) && /[}\]]\s*$/.test(msg.content) && msg.content.length > 60;
  const [expanded, setExpanded] = useState(false);
  // Vector 1: AI/web content is sanitized with DOMPurify BEFORE it can reach the
  // dangerouslySetInnerHTML sinks below — neutralizes injected <script>, <img
  // onerror=…>, javascript: URIs, etc. carried in the streamed reply.
  const renderedContent = useMemo(
    () => (isBigPlan && !expanded ? '' : sanitizeHtml(renderMarkdown(msg.content))),
    [msg.content, isBigPlan, expanded]
  );

  // Raw structured payload → render as escaped text inside a collapsible <details>.
  // React escapes string children, so no dangerouslySetInnerHTML is needed here.
  if (isTechnical) {
    return (
      <div className="bubble bubble-agent">
        <details>
          <summary style={{ cursor: 'pointer', fontWeight: 600, fontSize: 13, opacity: 0.85 }}>
            View Technical Details
          </summary>
          <pre style={{ marginTop: 10, maxHeight: 320, overflow: 'auto', fontSize: 12,
                        whiteSpace: 'pre-wrap', wordBreak: 'break-word', opacity: 0.9 }}>
            {msg.content}
          </pre>
        </details>
      </div>
    );
  }

  if (isBigPlan) {
    return (
      <div className="bubble bubble-agent">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 600 }}>
          <span>✅</span><span>Your plan is ready — {planSummary(msg.content)}</span>
        </div>
        <div style={{ fontSize: 13, opacity: 0.75, marginTop: 4 }}>
          See the day-by-day timeline and component cards below.
        </div>
        <button
          onClick={() => setExpanded(v => !v)}
          style={{ marginTop: 8, background: 'transparent', border: '1px solid currentColor',
                   borderRadius: 8, padding: '4px 10px', fontSize: 12, fontWeight: 600,
                   cursor: 'pointer', opacity: 0.8 }}
        >
          {expanded ? 'Hide full text ▴' : 'Show full text ▾'}
        </button>
        {expanded && <div style={{ marginTop: 12 }} dangerouslySetInnerHTML={{ __html: renderedContent }} />}
      </div>
    );
  }

  return (
    <div className={`bubble ${msg.role === 'user' ? 'bubble-user' : 'bubble-agent'}`}>
      {msg.role === 'assistant' ? <div dangerouslySetInnerHTML={{ __html: renderedContent }} /> : msg.content}
    </div>
  );
});

function Spinner() {
  return (
    <svg className="spin" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
      <path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83"/>
    </svg>
  );
}

const NODE_LABELS = {
  extract_metadata:    { icon: '📋', label: 'Reading message' },
  validator:           { icon: '🛡️', label: 'Validating' },
  master_orchestrator: { icon: '🎯', label: 'Routing intent' },
  cache_check:         { icon: '⚡', label: 'Cache check' },
  master_planner:      { icon: '🗺️', label: 'Planning trip' },
  critic:              { icon: '🔍', label: 'Quality review' },
  hitl_approval:       { icon: '✋', label: 'Awaiting approval' },
  cache_store:         { icon: '💾', label: 'Saving to cache' },
  researcher:          { icon: '🔎', label: 'Researching' },
  preferences_memory:  { icon: '🧠', label: 'Loading prefs' },
  summarizer:          { icon: '📝', label: 'Summarizing' },
};

const ONBOARDING_STEPS = [
  {
    key: 'destination',
    question: "Hi! I'm Marco 🌍 Where would you like to travel?",
    chips: ['🗼 Paris', '🗾 Tokyo', '🗽 New York', '🎡 London', '🌊 Barcelona'],
    placeholder: 'Type a city or country...',
  },
  {
    key: 'duration',
    question: (d) => `${d.destination.replace(/^\S+\s/, '')} sounds amazing! ✨ How many days?`,
    chips: ['3 days', '5 days', '7 days', '10 days', '2 weeks'],
    placeholder: 'e.g. 5 days, 2 weeks...',
  },
  {
    key: 'departure',
    question: 'Which airport will you fly from?',
    chips: ['TLV (Tel Aviv)', 'JFK (New York)', 'LHR (London)', 'CDG (Paris)', 'BER (Berlin)'],
    placeholder: 'e.g. TLV, JFK, LHR...',
  },
  {
    key: 'budget',
    question: "What's your total trip budget?",
    chips: ['$1,000', '$2,000', '$3,000', '$5,000', '$10,000', '💬 Flexible'],
    placeholder: 'e.g. $3,000 total...',
  },
  {
    key: 'preferences',
    question: 'Any special preferences for your trip?',
    chips: ['🏛️ Culture & Museums', '🏖️ Beach & Relax', '🍽️ Food & Dining', '🏔️ Adventure', '🌃 Nightlife', '⏭️ Skip'],
    placeholder: 'e.g. kosher food, museums, hiking...',
  },
];

function SidebarIconButton({ onClick, icon: Icon, title, t, dark }) {
  return (
    <button title={title} onClick={onClick} style={{ background: 'none', border: 'none', cursor: 'pointer', color: t.muted, padding: '4px', borderRadius: 6, display: 'flex', alignItems: 'center', justifyContent: 'center', transition: 'all 0.15s' }} onMouseEnter={e => { e.currentTarget.style.color = t.text; e.currentTarget.style.background = dark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.05)'; }} onMouseLeave={e => { e.currentTarget.style.color = t.muted; e.currentTarget.style.background = 'none'; }}>
      <Icon size={14} />
    </button>
  );
}


function SplashScreen({ onEnter }) {
  const [visible, setVisible] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [guestHover, setGuestHover] = useState(false);

  useEffect(() => { const t = setTimeout(() => setVisible(true), 60); return () => clearTimeout(t); }, []);

  const handleGoogleSuccess = (credentialResponse) => {
    // Decode the JWT for display fields; pass the RAW credential through so the
    // backend can verify it server-side and mint the signed session cookie (Vector 3).
    const payload = JSON.parse(atob(credentialResponse.credential.split('.')[1]));
    setLeaving(true);
    setTimeout(() => onEnter({ type: 'google', credential: credentialResponse.credential, sub: payload.sub, name: payload.name, email: payload.email, picture: payload.picture }), 700);
  };

  const handleGuest = () => {
    setLeaving(true);
    setTimeout(() => onEnter({ type: 'guest' }), 700);
  };

  return (
    <div style={{
      position: 'fixed', inset: 0, zIndex: 9999,
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      background: 'linear-gradient(135deg, #0a0f1e 0%, #111827 40%, #1a2540 70%, #0d1424 100%)',
      transition: 'opacity 0.7s ease, transform 0.7s ease',
      opacity: leaving ? 0 : visible ? 1 : 0,
      transform: leaving ? 'scale(1.04)' : 'scale(1)',
      overflow: 'hidden',
    }}>
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=Outfit:wght@300;400;500;600;700;800&display=swap');
      `}</style>

      {/* Subtle background glow */}
      <div style={{ position:'absolute', width:600, height:600, borderRadius:'50%', background:'radial-gradient(circle, rgba(56,189,248,0.07) 0%, transparent 70%)', top:'50%', left:'50%', transform:'translate(-50%,-50%)', pointerEvents:'none' }} />

      <div style={{ position:'relative', zIndex:2, textAlign:'center', display:'flex', flexDirection:'column', alignItems:'center', fontFamily:"'Outfit', sans-serif", width: 360 }}>

        {/* Logo */}
        <div style={{ fontSize:72, lineHeight:1, filter:'drop-shadow(0 6px 28px rgba(56,189,248,0.35))', marginBottom:8 }}>🌍</div>

        {/* Brand */}
        <div style={{ fontSize:11, fontWeight:700, letterSpacing:'0.28em', color:'rgba(56,189,248,0.65)', marginBottom:4 }}>LUXURY AI TRAVEL CONCIERGE</div>
        <h1 style={{ margin:'0 0 4px', fontSize:52, fontWeight:800, letterSpacing:'-0.04em', background:'linear-gradient(135deg, #f0f9ff 0%, #38bdf8 50%, #818cf8 100%)', WebkitBackgroundClip:'text', WebkitTextFillColor:'transparent' }}>marco</h1>
        <p style={{ margin:'0 0 36px', fontSize:13, color:'rgba(148,163,184,0.7)', fontWeight:400 }}>Your AI-powered travel companion</p>

        {/* Auth buttons */}
        <div style={{ width:'100%', display:'flex', flexDirection:'column', gap:12 }}>

          {/* Google SSO */}
          <div style={{ width: '100%', display: 'flex', justifyContent: 'center' }}>
            <GoogleLogin
              onSuccess={handleGoogleSuccess}
              onError={() => console.error('Google login failed')}
              theme="filled_black"
              size="large"
              text="continue_with"
              shape="rectangular"
              width="360"
            />
          </div>

          {/* Divider */}
          <div style={{ display:'flex', alignItems:'center', gap:12 }}>
            <div style={{ flex:1, height:1, background:'rgba(255,255,255,0.08)' }} />
            <span style={{ fontSize:12, color:'rgba(148,163,184,0.5)', fontFamily:"'Outfit', sans-serif" }}>or</span>
            <div style={{ flex:1, height:1, background:'rgba(255,255,255,0.08)' }} />
          </div>

          {/* Guest */}
          <button
            onClick={handleGuest}
            onMouseEnter={() => setGuestHover(true)}
            onMouseLeave={() => setGuestHover(false)}
            style={{
              width: '100%', padding: '13px 24px',
              background: guestHover ? 'linear-gradient(135deg, #0369a1, #38bdf8)' : 'linear-gradient(135deg, #0284c7, #0ea5e9)',
              border: 'none', borderRadius: 12, cursor: 'pointer',
              fontFamily:"'Outfit', sans-serif", fontSize: 15, fontWeight: 700,
              letterSpacing: '0.04em', color: '#fff',
              transition: 'all 0.2s ease',
              transform: guestHover ? 'translateY(-1px)' : 'none',
              boxShadow: guestHover ? '0 8px 28px rgba(56,189,248,0.45)' : '0 4px 16px rgba(56,189,248,0.25)',
            }}
          >
            Continue as Guest
          </button>
        </div>

        <p style={{ marginTop:20, fontSize:11, color:'rgba(100,116,139,0.6)', fontFamily:"'Outfit', sans-serif", lineHeight:1.6 }}>
          By continuing you agree to our Terms of Service
        </p>
      </div>
    </div>
  );
}

const initialNodeState = { active: [], completed: [], isLoading: false };
function nodeReducer(state, action) {
  switch (action.type) {
    case 'START': return { active: [], completed: [], isLoading: true };
    case 'NODE': return { ...state, active: [action.node], completed: state.completed.includes(action.node) ? state.completed : [...state.completed, action.node] };
    case 'DONE': return { ...state, active: [], isLoading: false };
    case 'RESET': return initialNodeState;
    case 'SET_HITL': return { ...state, active: ['hitl_approval'], isLoading: true };
    default: return state;
  }
}

export default function App() {
  const [showSplash, setShowSplash]           = useState(true);
  const [currentUser, setCurrentUser]         = useState(null); // { type, sub, name, email, picture } or { type: 'guest' }
  const [activeSession, setActiveSession]     = useState(() => localStorage.getItem('activeSession') || crypto.randomUUID());
  const [sessions, setSessions]               = useState(() => { try { const saved = localStorage.getItem('allSessions'); return saved ? JSON.parse(saved) : []; } catch { return []; } });
  const [messages, setMessages]               = useState([]);
  const [hitlPending, setHitlPending]         = useState(false);
  const [graphPaused, setGraphPaused]         = useState(false);
  const [prompt, setPrompt]                   = useState('');
  const [feedback, setFeedback]               = useState('');
  const [showUpdateInput, setShowUpdateInput] = useState(false);
  const [cacheHitlResolved, setCacheHitlResolved] = useState(false);
  const [cacheHitPrompted, setCacheHitPrompted] = useState(false);
  const [nodeState, dispatchNode]             = useReducer(nodeReducer, initialNodeState);
  const [, setKpi]                            = useState({ cacheStatus: 'Cache Miss', cacheTtl: 'Live Feed' });
  const [criticData, setCriticData]           = useState(null);
  const [menuOpen, setMenuOpen]               = useState(false);
  const [sidebarOpen, setSidebarOpen]         = useState(true);
  const [userMenuOpen, setUserMenuOpen]       = useState(false);
  const userMenuRef                           = useRef(null);
  const [theme, setTheme]                     = useState('light');
  const [animationsOn, setAnimationsOn]       = useState(true);
  const [logsOpen, setLogsOpen]               = useState(false);
  const [logLines, setLogLines]               = useState([]);
  const logsEndRef                            = useRef(null);
  const logEsRef                              = useRef(null);
  const [hasStartedChat, setHasStartedChat]   = useState(false);
  const [agentState, setAgentState]           = useState({});
  const [activeCard, setActiveCard]           = useState(null);
  const [mapHighlight, setMapHighlight]       = useState(null);   // itinerary row → map pin sync
  const [editingSession, setEditingSession]   = useState(null);
  const [editValue, setEditValue]             = useState('');
  const [sessionNames, setSessionNames]       = useState(() => { try { const saved = localStorage.getItem('sessionNames'); return saved ? JSON.parse(saved) : {}; } catch { return {}; } });
  // Onboarding conversation state
  const [obStep, setObStep]     = useState(0);
  const [obData, setObData]     = useState({});
  const [obMessages, setObMessages] = useState([]);
  const [showNextTrip, setShowNextTrip] = useState(false);
  const [mapExpanded, setMapExpanded] = useState(false);
  const [selectedDay, setSelectedDay] = useState(null);

  const abortRef  = useRef(null);
  const bottomRef = useRef(null);
  const messagesScrollRef = useRef(null);
  const shouldAutoScrollRef = useRef(true);
  const menuRef   = useRef(null);
  const dark = theme === 'dark';
  const sessionStorageKey = currentUser?.type === 'google' ? `allSessions_${currentUser.sub}` : 'allSessions';
  const sessionNamesKey   = currentUser?.type === 'google' ? `sessionNames_${currentUser.sub}` : 'sessionNames';

  const persistSessions = useCallback((nextSessions) => {
    try { localStorage.setItem(sessionStorageKey, JSON.stringify(nextSessions)); } catch { /* ignore storage failures */ }
  }, [sessionStorageKey]);

  const persistSessionNames = useCallback((nextNames) => {
    try { localStorage.setItem(sessionNamesKey, JSON.stringify(nextNames)); } catch { /* ignore storage failures */ }
  }, [sessionNamesKey]);

  useEffect(() => {
    if (currentUser?.type === 'google') {
      try { localStorage.setItem(`activeSession_${currentUser.sub}`, activeSession); } catch { /* ignore storage failures */ }
    }
  }, [activeSession, currentUser]);
  useEffect(() => { const h = e => { if (menuRef.current && !menuRef.current.contains(e.target)) setMenuOpen(false); }; document.addEventListener('mousedown', h); return () => document.removeEventListener('mousedown', h); }, []);
  useEffect(() => { const h = e => { if (userMenuRef.current && !userMenuRef.current.contains(e.target)) setUserMenuOpen(false); }; document.addEventListener('mousedown', h); return () => document.removeEventListener('mousedown', h); }, []);
  useEffect(() => {
    if (!shouldAutoScrollRef.current) return undefined;
    const frame = requestAnimationFrame(() => {
      const el = messagesScrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    });
    return () => cancelAnimationFrame(frame);
  }, [messages.length, nodeState.isLoading, hitlPending, showNextTrip, agentState.final_plan]);

  const handleMessagesScroll = () => {
    const el = messagesScrollRef.current;
    if (!el) return;
    shouldAutoScrollRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 180;
  };

  // ── Live log SSE connection ──────────────────────────────────────────────
  useEffect(() => {
    const es = new EventSource(`${BASE_URL}/logs/stream`, { withCredentials: true });
    logEsRef.current = es;
    es.onmessage = (e) => {
      try {
        const line = JSON.parse(e.data);
        setLogLines(prev => {
          const next = [...prev, line];
          return next.length > 500 ? next.slice(-500) : next;
        });
      } catch { /* ignore malformed log lines */ }
    };
    return () => es.close();
  }, []);

  useEffect(() => {
    if (logsOpen) logsEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [logLines, logsOpen]);

  const fetchState = useCallback(async (sid) => {
    try {
      const r = await fetch(`${BASE_URL}/session/${sid}/state`, { credentials: 'include' });
      if (!r.ok) return;
      const data = await r.json();
      const vals = data.values || {};

      vals._next = data.next || [];
      setAgentState(vals);

      const msgs = (vals.messages || []).map(m => {
        const content = m.content ?? m.kwargs?.content ?? String(m);
        const role = (m.type === 'human' || String(m.id || '').includes('Human')) ? 'user' : 'assistant';
        return { role, content: String(content) };
      }).filter(m => m.content.trim());

      setMessages(msgs);

      const isCacheHit = vals.cache_status && vals.cache_status.toLowerCase() === 'hit';
      const hasPlanResult = vals.planner_task_results && Object.values(vals.planner_task_results).some(v => v !== null && v !== undefined);

      if (msgs.length > 0 || hasPlanResult || vals.final_plan || vals.planner_structured_results || isCacheHit) {
        setHasStartedChat(true);
      } else {
        setHasStartedChat(false);
      }

      setKpi({ cacheStatus: vals.cache_status || 'Cache Miss', cacheTtl: vals.cache_ttl || 'Live Feed' });
      const cd = vals.critique_result || null;
      setCriticData(cd?.score != null ? cd : null);

      const isGraphPaused = vals._next.length > 0;
      setGraphPaused(isGraphPaused);
      const hasHitlIndication = vals.awaiting_hitl_decision ||
                                vals.awaiting_user_clarification ||
                                (vals.critique_result && !vals.planner_status?.includes('completed'));

      let isCacheHandled = false;
      try {
        const resolved = JSON.parse(localStorage.getItem('resolvedSessions') || '[]');
        if (resolved.includes(sid)) isCacheHandled = true;
      } catch { /* ignore malformed local storage */ }

      const cacheHitAwaiting = isCacheHit && !isGraphPaused && !cacheHitlResolved && !isCacheHandled;
      setHitlPending((isGraphPaused && hasHitlIndication) || cacheHitAwaiting);
    } catch (err) { console.error("Error fetching state:", err); }
  }, [cacheHitlResolved]);

  useEffect(() => {
    if (!activeSession) return undefined;
    const id = window.setTimeout(() => fetchState(activeSession), 0);
    return () => window.clearTimeout(id);
  }, [activeSession, fetchState]);

  const handleNewPlan = () => {
    const newId = crypto.randomUUID();
    setSessions(prev => {
      const updated = [...new Set([...prev, newId])];
      persistSessions(updated);
      return updated;
    });
    setActiveSession(newId);
    setMessages([]);
    setFeedback(''); setPrompt(''); setHasStartedChat(false); setShowUpdateInput(false); setCacheHitlResolved(false); setCacheHitPrompted(false); setGraphPaused(false);
    setAgentState({}); setActiveCard(null); setMapExpanded(false); setMapHighlight(null); setSelectedDay(null);
    setObStep(0); setObData({});
    setObMessages([{ role: 'assistant', content: ONBOARDING_STEPS[0].question, chips: ONBOARDING_STEPS[0].chips }]);
    setShowNextTrip(false);
  };

  const handleDelete = async (sid, e) => {
    e.stopPropagation();
    // Optimistic: remove from the list immediately, then confirm with the server.
    const prevSessions = sessions;
    const optimistic = sessions.filter(s => s !== sid);
    setSessions(optimistic);
    persistSessions(optimistic);
    try {
      const res = await fetch(`${BASE_URL}/session/${sid}`, { method: 'DELETE', credentials: 'include' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (sid === activeSession) handleNewPlan();
    } catch {
      // Rollback — restore the session we optimistically removed.
      setSessions(prevSessions);
      persistSessions(prevSessions);
      showToast('Could not delete that trip — restored it.');
    }
  };

  const handleStartEdit = (sid, e) => { e.stopPropagation(); setEditingSession(sid); setEditValue(sessionNames[sid] || sid.substring(0, 8) + '…'); };

  const handleSaveEdit = async (sid) => {
    setEditingSession(null);
    if (!editValue.trim()) return;
    const finalName = editValue.trim();
    // Optimistic: apply the new name immediately, capture the old one for rollback.
    const prevName = sessionNames[sid];
    const optimistic = { ...sessionNames, [sid]: finalName };
    setSessionNames(optimistic);
    persistSessionNames(optimistic);
    try {
      const res = await fetch(`${BASE_URL}/session/${sid}`, { method: 'PATCH', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: finalName }) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch {
      // Rollback — revert to the previous display name.
      setSessionNames(prev => {
        const reverted = { ...prev };
        if (prevName === undefined) delete reverted[sid]; else reverted[sid] = prevName;
        persistSessionNames(reverted);
        return reverted;
      });
      showToast('Rename failed — reverted.');
    }
  };

  const handleReset = async () => {
    if (!window.confirm('Are you sure you want to clear your local trips?')) return;
    for (const sid of sessions) {
      try { await fetch(`${BASE_URL}/session/${sid}`, { method: 'DELETE', credentials: 'include' }); } catch { /* ignore network failures */ }
    }
    setSessions([]);
    localStorage.removeItem(sessionStorageKey);
    localStorage.removeItem(sessionNamesKey);
    setMenuOpen(false);
    handleNewPlan();
  };

  const handleRefresh = () => { fetchState(activeSession); setMenuOpen(false); };

  const handlePrint = (e) => {
    e.stopPropagation();
    setMenuOpen(false);
    setTimeout(() => {
        window.print();
    }, 250);
  };

  const executeChat = async (userContent) => {
    setPrompt('');
    setMessages(prev => [...prev, { role: 'user', content: userContent }]);
    setHasStartedChat(true);
    dispatchNode({ type: 'START' });
    // Auto-name session from first direct message if it has no name yet
    setSessionNames(prev => {
      if (prev[activeSession]) return prev;
      const words = userContent.trim().split(/\s+/).slice(0, 5).join(' ');
      const label = words.length > 30 ? words.slice(0, 30) + '…' : words;
      const updated = { ...prev, [activeSession]: `💬 ${label}` };
      persistSessionNames(updated);
      return updated;
    });
    setCriticData(null);
    setShowUpdateInput(false);
    setCacheHitlResolved(false);
    setCacheHitPrompted(false);

    const controller = new AbortController(); abortRef.current = controller;
    try {
      // Vector 4: attach the Turnstile token so the backend can verify it (no-op
      // when TURNSTILE_SECRET/site key is unset). SSE uses a GET, so it rides as a query param.
      const captchaParam = captchaToken ? `&captcha=${encodeURIComponent(captchaToken)}` : '';
      const res = await fetch(`${BASE_URL}/chat/stream/${activeSession}?message=${encodeURIComponent(userContent)}${captchaParam}`, { signal: controller.signal, credentials: 'include' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const reader = res.body.getReader(); const decoder = new TextDecoder(); let buffer = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }); const lines = buffer.split('\n'); buffer = lines.pop();
        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          try {
            const ev = JSON.parse(line.slice(5).trim());
            if (ev.type === 'node') dispatchNode({ type: 'NODE', node: ev.node });
            else if (ev.type === 'done') {
              if (ev.reply) setMessages(prev => [...prev, { role: 'assistant', content: ev.reply }]);
              if (ev.cache_matched_query && !cacheHitPrompted) {
                const promptText = ev.query && ev.query !== ev.cache_matched_query
                  ? `Cache hit detected. Original request: "${ev.query}". Matched query: "${ev.cache_matched_query}". Please approve, update, or cancel this plan.`
                  : `Cache hit detected for the matched query: "${ev.cache_matched_query}". Please approve, update, or cancel this plan.`;
                setMessages(prev => [...prev, { role: 'assistant', content: promptText }]);
                setCacheHitPrompted(true);
              }
              dispatchNode({ type: 'DONE' });
              setTimeout(() => fetchState(activeSession), 300);
            } else if (ev.type === 'error') {
              setMessages(prev => [...prev, { role: 'assistant', content: `Error: ${ev.reply}` }]);
              dispatchNode({ type: 'DONE' });
            }
          } catch { /* ignore malformed stream event */ }
        }
      }
    } catch (err) {
      if (err.name !== 'AbortError') setMessages(prev => [...prev, { role: 'assistant', content: 'Connection lost. Please try again.' }]);
      dispatchNode({ type: 'DONE' });
    }
  }

  // Vector 4: Cloudflare Turnstile token, set by the widget below; sent on the chat request.
  const [captchaToken, setCaptchaToken] = useState(null);

  // ── Toast (Epic 3 — optimistic-UI rollback feedback) ──────────────────────
  const [toast, setToast] = useState(null);   // { kind: 'error'|'info', msg }
  const toastTimer = useRef(null);
  const showToast = useCallback((msg, kind = 'error') => {
    setToast({ msg, kind });
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 3500);
  }, []);

  const handleSend = e => {
    if (e) e.preventDefault();
    if (!prompt.trim() || nodeState.isLoading || graphPaused) return;   // inline validation: no empty/whitespace submit
    executeChat(prompt.trim());
  };

  const handleHitl = async action => {
    const isPaused = agentState?._next?.length > 0;
    const isCacheHit = agentState?.cache_status?.toLowerCase() === 'hit';

    if (!isPaused && isCacheHit) {
        setCacheHitlResolved(true);
        setHitlPending(false);
        setShowUpdateInput(false);

        try {
          const resolved = JSON.parse(localStorage.getItem('resolvedSessions') || '[]');
          if (!resolved.includes(activeSession)) {
            localStorage.setItem('resolvedSessions', JSON.stringify([...resolved, activeSession]));
          }
        } catch { /* ignore malformed local storage */ }

        if (action === 'approve') {
            setMessages(prev => [...prev, { role: 'assistant', content: 'Plan successfully approved from cache! Have a wonderful trip 🌍' }]);
        } else if (action === 'reject') {
            setCacheHitPrompted(false);
            executeChat(`Please update my plan based on this feedback: ${feedback}`);
            setFeedback('');
        } else if (action === 'cancel') {
            setMessages(prev => [...prev, { role: 'assistant', content: 'Plan review cancelled.' }]);
        }
        return;
    }

    // Optimistic: hide the review card the instant the user decides, so the UI
    // never feels like it's hanging on the resume round-trip. Roll back if it fails.
    setHitlPending(false);
    setShowUpdateInput(false);
    dispatchNode({ type: 'SET_HITL' });
    // hitl_approval_node expects decision values "approved"|"edit"|"cancelled",
    // not the UI's "approve"/"reject"/"cancel" action names.
    const decisionMap = { approve: 'approved', reject: 'edit', cancel: 'cancelled' };
    try {
      const res = await fetch(`${BASE_URL}/session/${activeSession}/resume`, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: decisionMap[action] || action, feedback }) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (data.reply) setMessages(prev => [...prev, { role: 'assistant', content: data.reply }]);
      setHitlPending(data.hitl || false); setFeedback('');
    } catch {
      // Rollback — bring the review card back so the user can retry the decision.
      setHitlPending(true);
      showToast('That action didn’t go through — please try again.');
    }
    finally {
      dispatchNode({ type: 'DONE' });
      fetchState(activeSession);
    }
  };

  // Reset onboarding when switching sessions
  useEffect(() => {
    const id = window.setTimeout(() => {
      setObStep(0);
      setObData({});
      setObMessages([{
        role: 'assistant',
        content: ONBOARDING_STEPS[0].question,
        chips: ONBOARDING_STEPS[0].chips,
      }]);
      setPrompt('');
      setShowNextTrip(false);
    }, 0);
    return () => window.clearTimeout(id);
  }, [activeSession]);

  // Show "another trip?" after plan is fully delivered and user is idle
  const prevLoadingRef = useRef(false);
  useEffect(() => {
    const planDone = agentState.final_plan && !nodeState.isLoading && !hitlPending && hasStartedChat;
    const wasLoading = prevLoadingRef.current;
    if (wasLoading && !nodeState.isLoading && planDone) {
      const t = setTimeout(() => setShowNextTrip(true), 1200);
      return () => clearTimeout(t);
    }
    prevLoadingRef.current = nodeState.isLoading;
  }, [nodeState.isLoading, agentState.final_plan, hitlPending, hasStartedChat]);

  const advanceOnboarding = (answer) => {
    const step = ONBOARDING_STEPS[obStep];
    const newData = { ...obData, [step.key]: answer };
    setObData(newData);
    const userMsg = { role: 'user', content: answer };
    const nextIdx = obStep + 1;
    if (nextIdx < ONBOARDING_STEPS.length) {
      const next = ONBOARDING_STEPS[nextIdx];
      const q = typeof next.question === 'function' ? next.question(newData) : next.question;
      setObMessages(prev => [...prev, userMsg, { role: 'assistant', content: q, chips: next.chips }]);
      setObStep(nextIdx);
    } else {
      setObMessages(prev => [...prev, userMsg, { role: 'assistant', content: 'Perfect! Planning your trip now... 🗺️' }]);
      setObStep(ONBOARDING_STEPS.length);
      const dest = newData.destination.replace(/^\S+\s/, '').split('(')[0].trim();
      // Auto-name session from destination + duration
      const sessionLabel = `✈️ ${dest}${newData.duration ? ` · ${newData.duration}` : ''}`;
      setSessionNames(prev => {
        const updated = { ...prev, [activeSession]: sessionLabel };
        persistSessionNames(updated);
        return updated;
      });
      const airport = (newData.departure || '').match(/^([A-Z]{3})/)?.[1] || (newData.departure || '').split('(')[0].trim();
      const prefs = (newData.preferences || '').includes('Skip') ? '' : (newData.preferences || '').replace(/^\S+\s/, '').trim();
      const budget = (newData.budget || '').replace('💬 Flexible', '').trim();
      const parts = [`Plan a trip to ${dest}`];
      if (newData.duration) parts.push(`for ${newData.duration}`);
      if (airport) parts.push(`from ${airport}`);
      if (budget) parts.push(`with a budget of ${budget}`);
      if (prefs) parts.push(`Preferences: ${prefs}`);
      executeChat(parts.join(', ') + '.');
    }
    setPrompt('');
  };

  const handleObChip = (chip) => { advanceOnboarding(chip); };
  const handleObSubmit = (e) => {
    if (e) e.preventDefault();
    if (!prompt.trim() || nodeState.isLoading) return;
    advanceOnboarding(prompt.trim());
  };

  const otherSessions = [...new Set([...sessions, activeSession])].filter(s => s !== activeSession);
  const scoreColor = s => s >= 8 ? '#10b981' : s >= 6 ? '#f59e0b' : '#ef4444';

  const t = dark ? {
    bg:        'transparent',
    surface:   'rgba(20, 24, 33, 0.82)',
    surfaceHi: 'rgba(28, 34, 46, 0.90)',
    border:    'rgba(255,255,255,0.07)',
    borderHi:  'rgba(255,255,255,0.14)',
    text:      '#f3f4f6',
    muted:     '#9ca3af',
    accent:    '#38bdf8',
    accentGlow:'rgba(56, 189, 248, 0.25)',
    green:     '#34d399',
    amber:     '#fbbf24',
    red:       '#f87171',
    sidebarBg: 'rgba(14, 18, 26, 0.88)'
  } : {
    bg:        'transparent',
    surface:   'rgba(252, 250, 247, 0.85)',
    surfaceHi: 'rgba(244, 239, 233, 0.95)',
    border:    'rgba(180, 170, 155, 0.22)',
    borderHi:  'rgba(140, 130, 115, 0.35)',
    text:      '#2d2722',
    muted:     '#7c7267',
    accent:    '#0284c7',
    accentGlow:'rgba(2, 132, 199, 0.2)',
    green:     '#15803d',
    amber:     '#b45309',
    red:       '#b91c1c',
    sidebarBg: 'rgba(247, 243, 237, 0.88)'
  };

  return (
    <GoogleOAuthProvider clientId={GOOGLE_CLIENT_ID}>
    <>
      {showSplash && <SplashScreen onEnter={async (user) => {
        // Vector 3: establish the signed HTTP-only session cookie BEFORE any
        // session-scoped fetch/SSE fires (state, chat, resume now require it).
        try {
          await fetch(`${BASE_URL}/auth/session`, {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(
              user.type === 'google' ? { credential: user.credential } : { guest: true }
            ),
          });
        } catch { /* offline/dev: proceed; protected calls will 401 until reachable */ }
        setCurrentUser(user);
        if (user.type === 'google') {
          // Restore or create a session namespaced to this Google user
          const storageKey = `activeSession_${user.sub}`;
          const savedSession = localStorage.getItem(storageKey);
          const session = savedSession || `${user.sub}_${crypto.randomUUID()}`;
          if (!savedSession) localStorage.setItem(storageKey, session);
          setActiveSession(session);
          // Restore their session list
          const savedSessions = localStorage.getItem(`allSessions_${user.sub}`);
          if (savedSessions) setSessions(JSON.parse(savedSessions));
          try {
            const savedNames = localStorage.getItem(`sessionNames_${user.sub}`);
            setSessionNames(savedNames ? JSON.parse(savedNames) : {});
          } catch {
            setSessionNames({});
          }
        } else {
          // Guest: fresh random session, no persistence
          setActiveSession(crypto.randomUUID());
          setSessions([]);
          try {
            const savedNames = localStorage.getItem('sessionNames');
            setSessionNames(savedNames ? JSON.parse(savedNames) : {});
          } catch {
            setSessionNames({});
          }
        }
        setShowSplash(false);
      }} />}

      <div style={{ display:'flex', height:'100vh', fontFamily:"'Outfit', sans-serif", color:t.text, overflow:'hidden', position:'relative' }}>
        <style>{`
          @import url('https://fonts.googleapis.com/css2?family=Outfit:wght@300;400;500;600;700&display=swap');
          *, *::before, *::after { box-sizing:border-box; margin:0; padding:0; }
          * { transition-property: background-color, background, color, border-color, box-shadow, fill; transition-duration: 0.4s; transition-timing-function: ease-in-out; }
          .plane-trail, .plane-trail *, .world-dots, .spin, .no-transition { transition: none !important; }

          .bg-canvas { position:fixed; inset:0; z-index:0; background: ${dark ? 'linear-gradient(135deg, #090d16 0%, #121824 40%, #1a2333 70%, #0e131f 100%)' : 'linear-gradient(135deg, #f5efe6 0%, #eae1d4 30%, #fdfbf7 70%, #f2eae1 100%)'}; }
          .bg-canvas::before { content:''; position:absolute; inset:0; background-image: radial-gradient(ellipse 80% 60% at 20% 20%, ${t.accentGlow} 0%, transparent 60%), radial-gradient(ellipse 60% 80% at 80% 80%, ${dark?'rgba(147,197,253,0.05)':'rgba(99,102,241,0.03)'} 0%, transparent 60%); }

          .plane-trail { position:fixed; z-index:1; pointer-events:none; }
          .plane-1 { top:8%;  animation: flyAcross1 22s linear infinite; }
          .plane-2 { top:28%; animation: flyAcross1 35s linear infinite 8s; }
          .plane-3 { top:55%; animation: flyAcross2 28s linear infinite 4s; }
          .plane-4 { top:72%; animation: flyAcross1 40s linear infinite 14s; }
          .plane-5 { top:42%; animation: flyAcross2 18s linear infinite 2s; }
          @keyframes flyAcross1 { 0% { transform: translateX(-150px) translateY(0px) scaleX(1); opacity:0; } 5% { opacity:1; } 95% { opacity:1; } 100% { transform: translateX(110vw) translateY(-30px) scaleX(1); opacity:0; } }
          @keyframes flyAcross2 { 0% { transform: translateX(110vw) translateY(0px) scaleX(-1); opacity:0; } 5% { opacity:1; } 95% { opacity:1; } 100% { transform: translateX(-150px) translateY(20px) scaleX(-1); opacity:0; } }

          .world-dots { position:fixed; inset:0; z-index:1; pointer-events:none; background-image: radial-gradient(circle, ${dark?'rgba(255,255,255,0.05)':'rgba(0,0,0,0.04)'} 1px, transparent 1px); background-size: 32px 32px; mask-image: radial-gradient(ellipse 90% 80% at 50% 50%, black 30%, transparent 80%); -webkit-mask-image: radial-gradient(ellipse 90% 80% at 50% 50%, black 30%, transparent 80%); animation: driftGrid 75s linear infinite; }
          @keyframes driftGrid { from { background-position:0 0; } to { background-position:32px 32px; } }
          ${!animationsOn ? '.plane-trail { display: none !important; } .world-dots { animation: none !important; }' : ''}

          ::-webkit-scrollbar { width:4px; } ::-webkit-scrollbar-track { background:transparent; } ::-webkit-scrollbar-thumb { background:${t.border}; border-radius:2px; }

          .spin { animation: spin 0.9s linear infinite; } @keyframes spin { to { transform:rotate(360deg); } }
          @keyframes fadeUp { from{opacity:0;transform:translateY(12px)} to{opacity:1;transform:translateY(0)} }
          .fade-up { animation: fadeUp 0.4s cubic-bezier(0.16, 1, 0.3, 1) forwards; }

          .npill { display:inline-flex; align-items:center; gap:6px; padding:4px 12px; border-radius:20px; font-size:11.5px; font-weight:600; border:1px solid; }
          .npill-active  { background:${t.accentGlow}; border-color:${t.accent}; color:${t.accent}; }
          .npill-done    { background:${dark?'rgba(16,185,129,0.1)':'rgba(21,128,61,0.08)'}; border-color:${t.green}; color:${t.green}; }
          .npill-waiting { background:transparent; border-color:${t.border}; color:${t.muted}; }

          .bubble { padding:18px 22px; border-radius:16px; font-size:14.5px; line-height:1.75; word-break:break-word; border:1px solid; position: relative; z-index: 2; backdrop-filter: blur(10px); }
          .bubble-user  { background: ${dark ? 'rgba(30, 41, 59, 0.7)' : 'rgba(235, 227, 214, 0.85)'}; border-color: ${dark ? 'rgba(255,255,255,0.08)' : 'rgba(2,132,199,0.1)'}; }
          .bubble-agent { background: ${t.surface}; border-color: ${t.border}; }

          .md-h1 { font-size:20px; font-weight:700; margin:18px 0 10px; letter-spacing: -0.01em; } .md-h2 { font-size:17px; font-weight:600; margin:16px 0 8px; color:${t.accent}; } .md-h3 { font-size:15px; font-weight:600; margin:12px 0 6px; } .md-p { margin:6px 0; } .md-ul { padding-left:20px; margin:6px 0; } .md-ul li { margin:4px 0; }

          .glass { background:${t.surface}; border:1px solid ${t.border}; border-radius:14px; position: relative; z-index: 2; backdrop-filter: blur(10px); }

          .sess-row { display:flex; align-items:center; justify-content:space-between; padding:9px 12px; border-radius:9px; cursor:pointer; font-size:12.5px; border:1px solid transparent; }
          .sess-row:hover { background:${dark?'rgba(255,255,255,0.04)':'rgba(2,132,199,0.04)'}; border-color:${t.border}; }
          .sess-row.active { background:${dark?'rgba(56,189,248,0.12)':'rgba(2,132,199,0.06)'}; border-color:${dark?'rgba(56,189,248,0.3)':'rgba(2,132,199,0.2)'}; font-weight: 500; }

          .btn { display:inline-flex; align-items:center; justify-content:center; gap:8px; border:none; border-radius:10px; cursor:pointer; font-family:inherit; font-weight:600; font-size:13px; position: relative; z-index: 2; transition: all 0.15s ease; }
          .btn:disabled { opacity:0.4; cursor:not-allowed; }
          .btn-primary { background:${t.accent}; color: ${dark ? '#111622' : '#ffffff'}; }
          .btn-primary:hover:not(:disabled) { filter:brightness(1.1); box-shadow:0 0 16px ${t.accentGlow}; }
          .btn-ghost { background:transparent; color:${t.muted}; }
          .btn-ghost:hover:not(:disabled) { background:${dark ? 'rgba(255, 255, 255, 0.05)' : 'rgba(0, 0, 0, 0.05)'}; color:${t.text}; }
          .btn-outline { background:transparent; color:${t.text}; border:1px solid ${t.border}; }
          .btn-outline:hover:not(:disabled) { background:${dark ? 'rgba(255, 255, 255, 0.03)' : 'rgba(0, 0, 0, 0.02)'}; border-color:${t.borderHi}; }

          /* Modals Buttons */
          .btn-green { background:${t.green}; color:#fff; }
          .btn-green:hover:not(:disabled) { background:#059669; }
          .btn-amber { background:${dark?'rgba(251,191,36,0.12)':'rgba(180,83,9,0.08)'}; color:${t.amber}; border:1px solid ${dark?'rgba(251,191,36,0.25)':'rgba(180,83,9,0.2)'}; }
          .btn-amber:hover:not(:disabled) { background:${dark?'rgba(251,191,36,0.2)':'rgba(180,83,9,0.15)'}; }
          .btn-red { background:${dark?'rgba(248,113,113,0.08)':'rgba(185,28,28,0.06)'}; color:${t.red}; border:1px solid ${dark?'rgba(248,113,113,0.2)':'rgba(185,28,28,0.18)'}; }
          .btn-red:hover:not(:disabled) { background:${dark?'rgba(248,113,113,0.15)':'rgba(185,28,28,0.12)'}; }

          .input-wrap { display:flex; align-items:center; gap:12px; padding:12px 16px; background:${t.surfaceHi}; border:1px solid ${t.border}; border-radius:14px; transition:border-color 0.2s, box-shadow 0.2s; }
          .input-wrap:focus-within { border-color:${t.accent}; box-shadow:0 4px 20px ${t.accentGlow}; }
          .input-field { flex:1; background:none; border:none; outline:none; color:${t.text}; font-family:inherit; font-size:14.5px; }
          .input-field::placeholder { color:${t.muted}; }

          .form-input { width: 100%; padding: 12px 14px; background: ${dark ? 'rgba(0,0,0,0.2)' : 'rgba(255,255,255,0.5)'}; border: 1px solid ${t.border}; border-radius: 10px; color: ${t.text}; font-family: inherit; font-size: 14px; outline: none; transition: border-color 0.2s; }
          .form-input:focus { border-color: ${t.accent}; }

          .dynamic-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 16px; }
          .dynamic-card { padding: 18px 20px; border-radius: 18px; border: 1px solid ${t.border}; background: ${dark ? 'rgba(18, 24, 35, 0.92)' : 'rgba(255, 255, 255, 0.95)'}; display: flex; flex-direction: column; gap: 12px; transition: transform 0.25s ease, border-color 0.25s ease, box-shadow 0.25s ease; cursor: pointer; box-shadow: 0 16px 36px rgba(0,0,0,0.08); }
          .dynamic-card:hover { transform: translateY(-4px); border-color: ${t.accent}; box-shadow: 0 24px 52px ${dark ? 'rgba(0,0,0,0.22)' : 'rgba(0,0,0,0.16)'}; }

          .menu-item { display:flex; align-items:center; justify-content:space-between; padding:10px 14px; font-size:13px; cursor:pointer; }
          .menu-item:hover { background:${dark?'rgba(255,255,255,0.04)':'rgba(2,132,199,0.04)'}; }
          .menu-danger { color:${t.red}; }

           @media print {
                .no-print, .sidebar, .left-panel header, .right-panel header, .btn, .input-wrap, .bg-canvas, .world-dots, .plane-trail {
                    display: none !important;
                }

                /* פותחים את ה-Container של התוכן */
                body, html, #root { height: auto !important; overflow: visible !important; }

                /* מוודאים שהתוכן המרכזי תופס את כל הדף */
                .left-panel, .right-panel {
                    display: block !important;
                    width: 100% !important;
                    overflow: visible !important;
                    position: static !important;
                }

                /* עיצוב הבועות והכרטיסיות להדפסה */
                .bubble, .dynamic-card {
                    border: 1px solid #ccc !important;
                    background: #fff !important;
                    color: #000 !important;
                    margin-bottom: 15px !important;
                    page-break-inside: avoid !important;
                    display: block !important;
                    width: 100% !important;
                }

                /* תיקון טקסט בתוך הבועות */
                .bubble *, .dynamic-card * {
                    color: #000 !important;
                }
          }

          /* --- התצוגה ה"סקסית" החדשה של רשימות מתוך קאש --- */
          .cache-modal-md { display: flex; flex-direction: column; gap: 16px; font-family: inherit; }
          .cache-modal-md ul, .cache-modal-md ol { list-style: none; padding: 0; margin: 12px 0; display: flex; flex-direction: column; gap: 10px; }
          .sexy-list { display: flex; flex-direction: column; gap: 10px; margin-top: 8px; width: 100%; }
          .sexy-list-item {
            background: ${dark ? 'rgba(255,255,255,0.03)' : 'rgba(0,0,0,0.02)'};
            padding: 14px 18px;
            border-radius: 12px;
            border-left: 4px solid ${t.accent};
            display: flex;
            flex-direction: column;
            gap: 4px;
            transition: all 0.25s ease;
            box-shadow: 0 4px 12px rgba(0,0,0,0.02);
          }
          .sexy-list-item:hover {
            transform: translateX(5px);
            background: ${dark ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.04)'};
            border-color: ${t.green};
          }
          .sexy-list-item-title { font-size: 14.5px; font-weight: 500; color: ${t.text}; line-height: 1.5; }
        `}</style>

        {/* ── Background layers ── */}
        <div className="bg-canvas" />
        <div className="world-dots" />

        {animationsOn && [
          { cls:'plane-1', size:90,  color: t.accent, opacity: dark?0.35:0.25 },
          { cls:'plane-2', size:55,  color: t.accent, opacity: dark?0.22:0.14 },
          { cls:'plane-3', size:110, color: t.accent, opacity: dark?0.30:0.20 },
          { cls:'plane-4', size:40,  color: t.accent, opacity: dark?0.25:0.12 },
          { cls:'plane-5', size:75,  color: t.accent, opacity: dark?0.28:0.18 },
        ].map(({ cls, size, color, opacity }) => (
          <div key={cls} className={`plane-trail ${cls}`} style={{ opacity }}>
            <svg width={size} height={size*0.45} viewBox="0 0 80 36" fill={color}>
              <path d="M76 18L4 2l6 14-6 2 6 14 72-14z"/>
              <path d="M10 16l-4 8 20-4" opacity="0.5"/>
            </svg>
          </div>
        ))}

        {/* ── Sidebar (ChatGPT-style) ── */}
        <div className="no-print" style={{
          width: sidebarOpen ? 220 : 0, minWidth: sidebarOpen ? 220 : 0,
          overflow: 'hidden', transition: 'width 0.3s cubic-bezier(0.16, 1, 0.3, 1), min-width 0.3s cubic-bezier(0.16, 1, 0.3, 1)',
          borderRight: `1px solid ${t.border}`, background: t.sidebarBg, backdropFilter: 'blur(15px)',
          display: 'flex', flexDirection: 'column', position: 'relative', zIndex: 10,
        }}>
          <div style={{ padding: '14px 10px', width: 220, display: 'flex', flexDirection: 'column', height: '100%' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14, padding: '2px 4px' }}>
              <span style={{ fontSize: 15, fontWeight: 800, color: t.text, letterSpacing: '-0.03em' }}>marco</span>
              <button className="btn btn-ghost" style={{ padding: 6, borderRadius: 8 }} onClick={() => setSidebarOpen(false)}><Icons.Menu size={15} /></button>
            </div>

            <button className="btn btn-outline" style={{ padding: '9px 12px', marginBottom: 14, width: '100%', fontSize: 13, borderRadius: 10, display: 'flex', alignItems: 'center', gap: 6, justifyContent: 'center' }} onClick={handleNewPlan}>
              <span style={{ fontSize: 16, lineHeight: 1 }}>+</span> New Journey
            </button>

            <div style={{ flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 1 }}>
              <div style={{ fontSize: 10, fontWeight: 700, color: t.muted, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '2px 8px', marginBottom: 2 }}>Current</div>
              <div className="sess-row active" style={{ cursor: 'default', borderRadius: 8, padding: '8px 10px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, overflow: 'hidden', flex: 1 }}>
                  {editingSession === activeSession ? (
                    <input autoFocus value={editValue} onChange={e => setEditValue(e.target.value)} onBlur={() => handleSaveEdit(activeSession)} onKeyDown={e => { if (e.key === 'Enter') handleSaveEdit(activeSession); if (e.key === 'Escape') setEditingSession(null); }} onClick={e => e.stopPropagation()} style={{ background: 'transparent', border: `1px solid ${t.accent}`, color: t.text, outline: 'none', borderRadius: 4, padding: '2px 6px', fontSize: 'inherit', width: '100%', fontFamily: 'inherit' }} />
                  ) : (
                    <span style={{ fontSize: 13, fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: t.text }}>
                      {sessionNames[activeSession] || 'New journey'}
                    </span>
                  )}
                </div>
                {!editingSession && (
                  <div style={{ display: 'flex', gap: 1, flexShrink: 0 }}>
                    <SidebarIconButton onClick={e => handleStartEdit(activeSession, e)} icon={Icons.Pencil} title="Rename" t={t} dark={dark} />
                    <SidebarIconButton onClick={e => handleDelete(activeSession, e)} icon={Icons.Trash} title="Delete" t={t} dark={dark} />
                  </div>
                )}
              </div>

              {otherSessions.length > 0 && (
                <>
                  <div style={{ fontSize: 10, fontWeight: 700, color: t.muted, letterSpacing: '0.08em', textTransform: 'uppercase', padding: '8px 8px 2px', marginTop: 6 }}>History</div>
                  {otherSessions.map(s => (
                    <div key={s} className="sess-row" style={{ borderRadius: 8, padding: '8px 10px' }} onClick={() => setActiveSession(s)}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, overflow: 'hidden', flex: 1 }}>
                        {editingSession === s ? (
                          <input autoFocus value={editValue} onChange={e => setEditValue(e.target.value)} onBlur={() => handleSaveEdit(s)} onKeyDown={e => { if (e.key === 'Enter') handleSaveEdit(s); if (e.key === 'Escape') setEditingSession(null); }} onClick={e => e.stopPropagation()} style={{ background: 'transparent', border: `1px solid ${t.accent}`, color: t.text, outline: 'none', borderRadius: 4, padding: '2px 6px', fontSize: 'inherit', width: '100%', fontFamily: 'inherit' }} />
                        ) : (
                          <span style={{ fontSize: 13, color: t.muted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {sessionNames[s] || s.substring(0, 14) + '…'}
                          </span>
                        )}
                      </div>
                      {editingSession !== s && (
                        <div style={{ display: 'flex', gap: 1, flexShrink: 0 }}>
                          <SidebarIconButton onClick={e => handleStartEdit(s, e)} icon={Icons.Pencil} title="Rename" t={t} dark={dark} />
                          <SidebarIconButton onClick={e => handleDelete(s, e)} icon={Icons.Trash} title="Delete" t={t} dark={dark} />
                        </div>
                      )}
                    </div>
                  ))}
                </>
              )}
            </div>
          </div>
        </div>

        {/* ── Main: Chat + Map ── */}
        <div style={{ flex: 1, display: 'flex', overflow: 'hidden', position: 'relative', zIndex: 5 }}>

          {/* ── Chat Panel ── */}
          <div className="left-panel" style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0, background: dark ? 'rgba(10, 15, 24, 0.4)' : 'rgba(250, 248, 245, 0.4)', overflow: 'hidden' }}>

            {/* ── Header (Apple-level) ── */}
            <div style={{ height: 52, display: 'flex', alignItems: 'center', padding: '0 16px 0 20px', gap: 6, borderBottom: `1px solid ${t.border}`, backdropFilter: 'blur(20px)', position: 'relative', zIndex: 10, flexShrink: 0 }}>
              {!sidebarOpen && (
                <button className="btn btn-ghost" style={{ padding: 7, borderRadius: 8, flexShrink: 0 }} onClick={() => setSidebarOpen(true)}>
                  <Icons.Menu size={15} />
                </button>
              )}

              {/* Session title */}
              <span style={{ fontSize: 13.5, fontWeight: 600, color: t.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, letterSpacing: '-0.01em' }}>
                {sessionNames[activeSession] || 'New journey'}
              </span>

              {/* Loading pill */}
              {nodeState.isLoading && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 5, padding: '3px 10px', borderRadius: 20, background: t.accentGlow, border: `1px solid ${t.accent}40`, flexShrink: 0 }}>
                  <Spinner />
                  <span style={{ fontSize: 11, fontWeight: 600, color: t.accent }}>Planning…</span>
                </div>
              )}

              {/* Controls */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 1, flexShrink: 0 }}>
                {/* Logs */}
                <button className="btn btn-ghost" onClick={() => setLogsOpen(o => !o)} title="Backend logs" style={{ padding: 7, borderRadius: 8, position: 'relative', color: logsOpen ? '#38bdf8' : t.muted, fontSize: 15 }}>
                  🖥
                  {logLines.length > 0 && <span style={{ position: 'absolute', top: 5, right: 5, width: 5, height: 5, borderRadius: '50%', background: '#38bdf8' }} />}
                </button>

                {/* Theme toggle */}
                <button className="btn btn-ghost" onClick={() => setTheme(dark ? 'light' : 'dark')} title={dark ? 'Switch to light' : 'Switch to dark'} style={{ padding: 7, borderRadius: 8, fontSize: 15, color: t.muted }}>
                  {dark ? '☀️' : '🌙'}
                </button>

                {/* More menu */}
                <div ref={menuRef} style={{ position: 'relative' }}>
                  <button className="btn btn-ghost" style={{ padding: 7, borderRadius: 8, color: t.muted }} onClick={() => setMenuOpen(v => !v)}>
                    <Icons.More size={15} />
                  </button>
                  {menuOpen && (
                    <div style={{ position: 'absolute', right: 0, top: 'calc(100% + 8px)', width: 200, background: t.surfaceHi, border: `1px solid ${t.border}`, borderRadius: 14, boxShadow: `0 16px 48px ${dark ? 'rgba(0,0,0,0.55)' : 'rgba(0,0,0,0.12)'}`, overflow: 'hidden', zIndex: 100 }}>
                      <div className="menu-item" onClick={handleRefresh}>Refresh Session</div>
                      <div style={{ height: 1, background: t.border }} />
                      <div className="menu-item" onClick={() => { setAnimationsOn(v => !v); setMenuOpen(false); }}>
                        {animationsOn ? 'Disable' : 'Enable'} animations ✈️
                      </div>
                      <div style={{ height: 1, background: t.border }} />
                      <div className="menu-item" onClick={e => handlePrint(e)}>Print itinerary</div>
                      <div style={{ height: 1, background: t.border }} />
                      <div className="menu-item menu-danger" onClick={handleReset}>Erase all data</div>
                    </div>
                  )}
                </div>

                <div style={{ width: 1, height: 18, background: t.border, margin: '0 6px' }} />

                {/* User avatar */}
                {currentUser?.type === 'google' ? (
                  <div ref={userMenuRef} style={{ position: 'relative' }}>
                    <div
                      onClick={() => setUserMenuOpen(o => !o)}
                      style={{ width: 28, height: 28, borderRadius: '50%', overflow: 'hidden', border: `2px solid ${t.border}`, flexShrink: 0, cursor: 'pointer', transition: 'border-color 0.2s' }}
                      onMouseEnter={e => e.currentTarget.style.borderColor = t.accent}
                      onMouseLeave={e => e.currentTarget.style.borderColor = t.border}
                    >
                      {currentUser.picture
                        ? <img src={currentUser.picture} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
                        : <div style={{ width: '100%', height: '100%', background: t.accent, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 11, fontWeight: 700, color: '#fff' }}>{currentUser.email?.[0]?.toUpperCase() || 'U'}</div>}
                    </div>
                    {userMenuOpen && (
                      <div style={{ position: 'absolute', top: 38, right: 0, minWidth: 200, background: dark ? '#1e2533' : '#ffffff', border: `1px solid ${t.border}`, borderRadius: 14, boxShadow: '0 12px 36px rgba(0,0,0,0.16)', zIndex: 1000, overflow: 'hidden' }}>
                        <div style={{ padding: '14px 16px', borderBottom: `1px solid ${t.border}` }}>
                          {currentUser.name && <div style={{ fontSize: 13, fontWeight: 600, color: t.text, marginBottom: 2 }}>{currentUser.name}</div>}
                          <div style={{ fontSize: 11, color: t.muted, overflow: 'hidden', textOverflow: 'ellipsis' }}>{currentUser.email}</div>
                        </div>
                        <button onClick={() => { setUserMenuOpen(false); setCurrentUser(null); setShowSplash(true); setMessages([]); setSessions([]); }} style={{ width: '100%', padding: '11px 16px', background: 'transparent', border: 'none', cursor: 'pointer', textAlign: 'left', fontSize: 13, fontWeight: 500, color: '#ef4444', fontFamily: "'Outfit', sans-serif" }}>Sign out</button>
                      </div>
                    )}
                  </div>
                ) : (
                  <button onClick={() => { setShowSplash(true); setCurrentUser(null); setMessages([]); setSessions([]); }} title="Home" style={{ width: 28, height: 28, borderRadius: '50%', background: dark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.06)', border: `1px solid ${t.border}`, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 14, color: t.muted }}>←</button>
                )}
              </div>
            </div>

            {/* Messages */}
            <div ref={messagesScrollRef} onScroll={handleMessagesScroll} style={{ flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column', padding: '28px 0' }}>
              <div style={{ maxWidth: 720, width: '100%', margin: '0 auto', padding: '0 24px', display: 'flex', flexDirection: 'column', gap: 22 }}>

                {/* Empty state — welcoming hero above the onboarding pills (Epic 3) */}
                {!hasStartedChat && messages.length === 0 && (
                  <div className="fade-up" style={{ textAlign: 'center', padding: '8px 0 4px' }}>
                    <div style={{ fontSize: 40, lineHeight: 1, marginBottom: 10 }}>🧭</div>
                    <h2 style={{ fontSize: 24, fontWeight: 800, letterSpacing: '-0.02em', color: t.text, margin: '0 0 6px' }}>
                      Plan your next adventure
                    </h2>
                    <p style={{ fontSize: 14, color: t.muted, margin: '0 auto', maxWidth: 420, lineHeight: 1.5 }}>
                      Tell me where you’re headed — or pick a starter below and I’ll build a full itinerary, flights, stays and a live map.
                    </p>
                  </div>
                )}

                {/* Onboarding flow */}
                {!hasStartedChat && messages.length === 0 && obMessages.map((m, i) => (
                  <div key={i} className="fade-up" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <span style={{ fontSize: 10, fontWeight: 700, color: t.muted, textTransform: 'uppercase', letterSpacing: '0.08em' }}>
                      {m.role === 'user' ? (currentUser?.name || 'you') : 'marco'}
                    </span>
                    <div className={`bubble ${m.role === 'user' ? 'bubble-user' : 'bubble-agent'}`} style={{ maxWidth: '85%', alignSelf: m.role === 'user' ? 'flex-end' : 'flex-start' }}>
                      {m.content}
                    </div>
                    {m.role === 'assistant' && i === obMessages.length - 1 && m.chips && (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 4 }}>
                        {m.chips.map(chip => (
                          <button key={chip} onClick={() => handleObChip(chip)} className="btn btn-outline" style={{ padding: '7px 16px', fontSize: 13, borderRadius: 20, fontWeight: 500 }}>
                            {chip}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                ))}

                {/* Backend chat messages */}
                {(hasStartedChat || messages.length > 0) && messages.map((msg, idx) => (
                  <div key={idx} className="fade-up" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <span style={{ fontSize: 10, fontWeight: 700, color: t.muted, textTransform: 'lowercase', letterSpacing: '0.08em' }}>
                      {msg.role === 'user' ? (currentUser?.name?.toLowerCase() || 'guest') : 'marco'}
                    </span>
                    <div style={{ maxWidth: msg.role === 'user' ? '85%' : '100%', alignSelf: msg.role === 'user' ? 'flex-end' : 'flex-start' }}>
                      <MemoizedMessage msg={msg} />
                    </div>
                  </div>
                ))}

                {/* Inline plan cards — flights + itinerary */}
                {(hasStartedChat || messages.length > 0) && agentState.final_plan && !nodeState.isLoading && (() => {
                  const budget = getBudgetBreakdown(agentState.final_plan, agentState.trip_context);
                  const backendOverBudget = Boolean(agentState?.over_budget);
                  const trips = budget.trips;
                  const itinerary = agentState.final_plan.itinerary || [];
                  const hotels = budget.hotels;
                  const activities = budget.activities;
                  if (trips.length === 0 && itinerary.length === 0 && hotels.length === 0) return null;
                  return (
                    <div className="fade-up" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                      {criticData && (
                        <span style={{ padding: '4px 12px', borderRadius: 20, fontSize: 11, fontWeight: 700, background: `${scoreColor(criticData.score)}15`, color: scoreColor(criticData.score), border: `1px solid ${scoreColor(criticData.score)}40`, alignSelf: 'flex-start' }}>
                          ★ Quality Score: {criticData.score}/10
                        </span>
                      )}
                      {trips.length > 0 && (
                        <div className="glass" style={{ padding: '18px 22px', cursor: 'pointer', transition: 'all 0.2s ease' }}
                          onClick={() => setActiveCard('fetch_flights')}
                          onMouseEnter={e => { e.currentTarget.style.borderColor = t.accent; e.currentTarget.style.transform = 'translateY(-1px)'; }}
                          onMouseLeave={e => { e.currentTarget.style.borderColor = ''; e.currentTarget.style.transform = ''; }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14 }}>
                            <div style={{ background: t.accentGlow, padding: 8, borderRadius: 10, color: t.accent }}><Icons.Flight size={16} /></div>
                            <span style={{ fontWeight: 700, fontSize: 15, color: t.text }}>Flights</span>
                            <span style={{ marginLeft: 'auto', fontSize: 11, color: t.muted, fontWeight: 500 }}>tap for details →</span>
                          </div>
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                            {trips.map((trip, i) => {
                              const route = getFlightRoute(trip, agentState.final_plan, agentState.trip_context);
                              const details = [trip.airline, trip.flight_number, trip.date, trip.duration].filter(Boolean).join(' · ');
                              return (
                                <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '10px 14px', background: dark ? 'rgba(255,255,255,0.03)' : 'rgba(0,0,0,0.02)', borderRadius: 10, border: `1px solid ${t.border}` }}>
                                  <span style={{ fontSize: 18 }}>✈️</span>
                                  <div style={{ flex: 1 }}>
                                    <div style={{ fontSize: 14, fontWeight: 600, color: t.text }}>{route.origin} → {route.destination}</div>
                                    <div style={{ fontSize: 12, color: t.muted, marginTop: 2 }}>{details || 'Flight option'}</div>
                                  </div>
                                  {trip.price != null && <span style={{ fontSize: 14, fontWeight: 700, color: t.green }}>${typeof trip.price === 'number' ? trip.price.toLocaleString() : trip.price}</span>}
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}
                      {/* ── Budget Breakdown ── */}
                      {(() => {
                        const { days, nights, flightCost, hotelCost, activitiesCost: actCost, total } = budget;
                        if (total < 1) return null;
                        const segs = [
                          { label: 'Flights', cost: flightCost, color: '#60a5fa', emoji: '✈️' },
                          { label: `Hotels${days ? ` (${nights}n)` : ''}`, cost: hotelCost, color: '#f59e0b', emoji: '🏨' },
                          { label: 'Activities', cost: actCost, color: '#10b981', emoji: '🎯' },
                        ].filter(s => s.cost > 0);
                        return (
                          <div className="glass fade-up" style={{ padding: '18px 22px', border: `1px solid ${backendOverBudget ? t.red : t.border}` }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 14 }}>
                              <span style={{ fontSize: 16 }}>💰</span>
                              <span style={{ fontWeight: 700, fontSize: 14, color: t.text }}>Budget Breakdown</span>
                              <span style={{ marginLeft: 'auto', fontWeight: 800, fontSize: 15, color: backendOverBudget ? t.red : t.accent }}>${total.toLocaleString()}</span>
                            </div>
                            {backendOverBudget && (
                              <div style={{ marginBottom: 12, padding: '9px 12px', borderRadius: 10, background: dark ? 'rgba(248,113,113,0.12)' : 'rgba(185,28,28,0.08)', color: t.red, border: `1px solid ${dark ? 'rgba(248,113,113,0.25)' : 'rgba(185,28,28,0.18)'}`, fontSize: 12.5, fontWeight: 700 }}>
                                Over budget by ${budget.overage.toLocaleString()} · budget ${budget.budget.toLocaleString()}
                              </div>
                            )}
                            {/* Bar */}
                            <div style={{ display: 'flex', borderRadius: 8, overflow: 'hidden', height: 10, gap: 2, marginBottom: 14 }}>
                              {segs.map(s => (
                                <div key={s.label} title={`${s.label}: $${s.cost.toLocaleString()}`} style={{ flex: s.cost / total, background: s.color, minWidth: 4, transition: 'flex 0.4s' }} />
                              ))}
                            </div>
                            {/* Legend */}
                            <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
                              {segs.map(s => (
                                <div key={s.label} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                  <div style={{ width: 10, height: 10, borderRadius: 3, background: s.color, flexShrink: 0 }} />
                                  <span style={{ fontSize: 12, color: t.muted }}>{s.emoji} {s.label}</span>
                                  <span style={{ fontSize: 12, fontWeight: 700, color: t.text }}>${s.cost.toLocaleString()}</span>
                                  <span style={{ fontSize: 11, color: t.muted }}>({Math.round((s.cost / total) * 100)}%)</span>
                                </div>
                              ))}
                            </div>
                          </div>
                        );
                      })()}

                      {itinerary.length > 0 && (
                        <DayItinerary
                          itinerary={itinerary}
                          t={t}
                          dark={dark}
                          onSelectItem={(item) => {
                            const name = (item.title || '').replace(/^Check (in|out)\s+[—-]\s*/i, '').trim();
                            setMapHighlight(name);
                          }}
                          onDayChange={(day) => {
                            const dayObj = itinerary.find(d => d.day === day);
                            if (!dayObj) return;
                            const names = dayObj.items
                              .filter(item => ['activity', 'checkin', 'checkout', 'event'].includes(item.type))
                              .map(item => item.title.replace(/^Check (in|out)\s+[—-]\s*/i, '').trim())
                              .filter(Boolean);
                            setSelectedDay(names.length ? names : null);
                          }}
                        />
                      )}
                      {itinerary.length === 0 && (hotels.length > 0 || activities.length > 0) && (
                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                          {hotels.length > 0 && <span className="npill npill-done">🏨 {hotels.length} Hotels</span>}
                          {activities.length > 0 && <span className="npill npill-done">🎯 {activities.length} Activities</span>}
                          <button className="btn btn-outline" style={{ padding: '4px 12px', fontSize: 12, borderRadius: 20 }} onClick={() => setActiveCard('fetch_hotels')}>View Details</button>
                        </div>
                      )}
                    </div>
                  );
                })()}

                {/* ── Inline Map Card ── */}
                {(() => {
                  const coords = agentState?.web_enrichment?.coordinates || agentState?.final_plan?.web_enrichment?.coordinates;
                  const dest = agentState?.trip_context?.destination_city || agentState?.trip_context?.destination_country || '';
                  if ((!coords && !dest) || (!hasStartedChat && messages.length === 0)) return null;
                  const hotels = agentState?.final_plan?.hotels || [];
                  const acts = agentState?.final_plan?.activities || [];
                  const airport = agentState?.final_plan?.trip_summary?.origin_airport || '';
                  const googleUrl = coords
                    ? `https://www.google.com/maps/search/${encodeURIComponent(dest)}/@${coords.lat},${coords.lng},14z`
                    : `https://www.google.com/maps/search/${encodeURIComponent(dest)}`;
                  return (
                    <div className="fade-up" style={{ borderRadius: 18, overflow: 'hidden', border: `1px solid ${t.border}`, background: t.surface, boxShadow: `0 4px 20px ${dark ? 'rgba(0,0,0,0.3)' : 'rgba(0,0,0,0.06)'}` }}>
                      <div style={{ padding: '12px 16px', display: 'flex', alignItems: 'center', gap: 8, borderBottom: `1px solid ${t.border}` }}>
                        <span style={{ fontSize: 14 }}>📍</span>
                        <span style={{ fontSize: 13.5, fontWeight: 700, color: t.text, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{dest}</span>
                        <a href={googleUrl} target="_blank" rel="noopener noreferrer" style={{ fontSize: 11, color: t.accent, textDecoration: 'none', fontWeight: 600, padding: '4px 10px', borderRadius: 20, background: t.accentGlow, flexShrink: 0 }}>
                          Maps ↗
                        </a>
                        <button
                          onClick={() => setMapExpanded(true)}
                          title="Expand map"
                          style={{ padding: 6, borderRadius: 8, background: dark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.05)', border: 'none', cursor: 'pointer', color: t.muted, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
                          onMouseEnter={e => { e.currentTarget.style.color = t.text; e.currentTarget.style.background = dark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.08)'; }}
                          onMouseLeave={e => { e.currentTarget.style.color = t.muted; e.currentTarget.style.background = dark ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.05)'; }}
                        >
                          <Icons.Expand size={14} />
                        </button>
                      </div>
                      <div style={{ height: 340, cursor: 'crosshair' }}>
                        <TravelMap
                          coords={coords}
                          hotels={hotels}
                          activities={acts}
                          destinationCity={dest}
                          originAirport={airport}
                          isDark={dark}
                          highlightName={mapHighlight}
                          focusNames={selectedDay}
                        />
                      </div>
                    </div>
                  );
                })()}

                {/* HITL inline */}
                {(hasStartedChat || messages.length > 0) && hitlPending && (
                  <div className="glass fade-up" style={{ padding: '22px 24px', border: `2px solid ${t.accent}`, background: dark ? 'rgba(2, 132, 199, 0.08)' : 'rgba(2, 132, 199, 0.04)' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 }}>
                      <div style={{ background: t.accent, color: dark ? '#111622' : '#fff', padding: 7, borderRadius: 8 }}><Icons.Check size={15} /></div>
                      <h3 style={{ fontSize: 15, fontWeight: 700, color: t.text, margin: 0 }}>Review Required</h3>
                    </div>
                    <p style={{ color: t.muted, fontSize: 13.5, marginBottom: 16, lineHeight: 1.5 }}>Your itinerary is ready. Please approve, request changes, or cancel.</p>
                    {agentState?.cache_status?.toLowerCase() === 'hit' && agentState?.cache_matched_query && (
                      <div style={{ marginBottom: 14, padding: '10px 14px', borderRadius: 10, background: dark ? 'rgba(16,185,129,0.1)' : 'rgba(16,185,129,0.12)', border: `1px solid ${t.green}`, color: t.text, fontSize: 13 }}>
                        <strong>Cache hit:</strong> {agentState.cache_matched_query}
                      </div>
                    )}
                    {!showUpdateInput ? (
                      <div style={{ display: 'flex', gap: 10 }}>
                        {!agentState?.over_budget && (
                          <button className="btn btn-green" onClick={() => handleHitl('approve')} style={{ flex: 1, padding: '11px' }} disabled={nodeState.isLoading}>✅ Approve</button>
                        )}
                        <button className="btn btn-amber" onClick={() => setShowUpdateInput(true)} style={{ flex: 1, padding: '11px' }} disabled={nodeState.isLoading}>✏️ Update</button>
                        <button className="btn btn-red" onClick={() => handleHitl('cancel')} style={{ flex: 1, padding: '11px' }} disabled={nodeState.isLoading}>✕ Cancel</button>
                      </div>
                    ) : (
                      <div className="fade-up">
                        <textarea className="form-input" placeholder="What would you like to change? (e.g. 'Switch to a 5-star hotel near the center')" value={feedback} onChange={e => setFeedback(e.target.value)} style={{ minHeight: '80px', resize: 'vertical', marginBottom: 12, background: t.surfaceHi }} autoFocus />
                        <div style={{ display: 'flex', gap: 10 }}>
                          <button className="btn btn-primary" onClick={() => handleHitl('reject')} style={{ flex: 1, padding: '11px' }} disabled={nodeState.isLoading || !feedback.trim()}>Submit Update</button>
                          <button className="btn btn-ghost" onClick={() => setShowUpdateInput(false)} style={{ padding: '11px 16px' }} disabled={nodeState.isLoading}>Back</button>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* Loading indicator */}
                {nodeState.isLoading && (
                  <div className="fade-up" style={{ padding: '18px 22px', background: t.surface, borderRadius: 16, border: `1px solid ${t.border}` }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 600, color: t.accent, marginBottom: 14 }}>
                      <Spinner /> Orchestrating your itinerary...
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                      {Object.keys(NODE_LABELS).filter(node => nodeState.active.includes(node) || nodeState.completed.includes(node)).map(node => {
                        const isActive = nodeState.active.includes(node);
                        const isDone = nodeState.completed.includes(node) && !isActive;
                        const { icon, label } = NODE_LABELS[node];
                        return (
                          <span key={node} className={`npill ${isActive ? 'npill-active' : isDone ? 'npill-done' : 'npill-waiting'}`}>
                            {isActive ? <Spinner /> : icon} {label}
                          </span>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Another trip? prompt */}
                {showNextTrip && (
                  <div className="fade-up" style={{ padding: '20px 22px', background: t.surface, borderRadius: 18, border: `1px solid ${t.border}` }}>
                    <p style={{ fontSize: 14.5, color: t.text, marginBottom: 14, lineHeight: 1.6 }}>
                      🌍 Want to plan another trip?
                    </p>
                    <div style={{ display: 'flex', gap: 10 }}>
                      <button className="btn btn-primary" style={{ padding: '10px 22px', borderRadius: 20, fontSize: 13 }} onClick={() => {
                        handleNewPlan();
                      }}>
                        Yes, let's go! ✈️
                      </button>
                      <button className="btn btn-ghost" style={{ padding: '10px 22px', borderRadius: 20, fontSize: 13, border: `1px solid ${t.border}` }} onClick={() => setShowNextTrip(false)}>
                        No thanks
                      </button>
                    </div>
                  </div>
                )}

                <div ref={bottomRef} />
              </div>
            </div>

            {/* Chat input */}
            <div style={{ borderTop: `1px solid ${t.border}`, padding: '14px 24px', background: dark ? 'rgba(10, 15, 24, 0.6)' : 'rgba(250, 248, 245, 0.6)', backdropFilter: 'blur(20px)', flexShrink: 0 }}>
              <div style={{ maxWidth: 720, margin: '0 auto' }}>
                <form onSubmit={(!hasStartedChat && messages.length === 0 && obStep < ONBOARDING_STEPS.length) ? handleObSubmit : handleSend}>
                  <div className="input-wrap" style={{ borderRadius: 28, padding: '8px 8px 8px 20px', boxShadow: `0 2px 12px ${t.accentGlow}` }}>
                    <input
                      className="input-field"
                      type="text"
                      value={prompt}
                      onChange={e => setPrompt(e.target.value)}
                      disabled={nodeState.isLoading || (graphPaused && (hasStartedChat || messages.length > 0))}
                      placeholder={
                        graphPaused && (hasStartedChat || messages.length > 0) ? 'Review the plan above before continuing…' :
                        (!hasStartedChat && messages.length === 0 && obStep < ONBOARDING_STEPS.length) ? (ONBOARDING_STEPS[obStep]?.placeholder || 'Type your answer...') :
                        'Ask anything about your trip...'
                      }
                    />
                    <button type="submit" className="btn btn-primary" disabled={nodeState.isLoading || (graphPaused && (hasStartedChat || messages.length > 0)) || !prompt.trim()} style={{ padding: '10px 14px', borderRadius: 20, minWidth: 44 }}>
                      {nodeState.isLoading ? <Spinner /> : <Icons.Send size={16} />}
                    </button>
                  </div>
                  {/* Vector 4: Cloudflare Turnstile — rendered only when a site key is configured. */}
                  {TURNSTILE_SITE_KEY && (
                    <div style={{ marginTop: 10, display: 'flex', justifyContent: 'center' }}>
                      <Turnstile
                        siteKey={TURNSTILE_SITE_KEY}
                        onSuccess={setCaptchaToken}
                        onExpire={() => setCaptchaToken(null)}
                        onError={() => setCaptchaToken(null)}
                        options={{ theme: dark ? 'dark' : 'light', size: 'flexible' }}
                      />
                    </div>
                  )}
                </form>
              </div>
            </div>
          </div>

          {/* ── Map Expanded Modal (global, fixed) ── */}
          {mapExpanded && (() => {
            const coords = agentState?.web_enrichment?.coordinates || agentState?.final_plan?.web_enrichment?.coordinates;
            const dest = agentState?.trip_context?.destination_city || agentState?.trip_context?.destination_country || '';
            const hotels = agentState?.final_plan?.hotels || [];
            const acts = agentState?.final_plan?.activities || [];
            const airport = agentState?.final_plan?.trip_summary?.origin_airport || '';
            const googleUrl = coords
              ? `https://www.google.com/maps/search/${encodeURIComponent(dest)}/@${coords.lat},${coords.lng},14z`
              : `https://www.google.com/maps/search/${encodeURIComponent(dest)}`;
            return (
              <div
                className="fade-up"
                style={{ position: 'fixed', inset: 0, zIndex: 300, background: 'rgba(0,0,0,0.72)', backdropFilter: 'blur(14px)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 40 }}
                onClick={() => setMapExpanded(false)}
              >
                <div
                  style={{ width: '100%', maxWidth: 920, height: '82vh', background: t.surfaceHi, border: `1px solid ${t.borderHi}`, borderRadius: 22, overflow: 'hidden', display: 'flex', flexDirection: 'column', boxShadow: '0 40px 100px rgba(0,0,0,0.55)' }}
                  onClick={e => e.stopPropagation()}
                >
                  <div style={{ height: 54, display: 'flex', alignItems: 'center', padding: '0 14px 0 20px', borderBottom: `1px solid ${t.border}`, gap: 10, flexShrink: 0 }}>
                    <span style={{ fontSize: 15 }}>📍</span>
                    <span style={{ fontSize: 15, fontWeight: 700, color: t.text, flex: 1, letterSpacing: '-0.01em' }}>{dest}</span>
                    <a href={googleUrl} target="_blank" rel="noopener noreferrer" style={{ fontSize: 12, color: t.accent, textDecoration: 'none', fontWeight: 600, padding: '5px 12px', borderRadius: 20, background: t.accentGlow }}>
                      Open in Google Maps ↗
                    </a>
                    <button
                      onClick={() => setMapExpanded(false)}
                      style={{ padding: 8, borderRadius: 10, background: dark ? 'rgba(255,255,255,0.07)' : 'rgba(0,0,0,0.06)', border: 'none', cursor: 'pointer', color: t.muted, display: 'flex', alignItems: 'center', justifyContent: 'center' }}
                    >
                      <Icons.X size={16} />
                    </button>
                  </div>
                  <div style={{ flex: 1, overflow: 'hidden', minHeight: 0 }}>
                    <TravelMap
                      coords={coords}
                      hotels={hotels}
                      activities={acts}
                      destinationCity={dest}
                      originAirport={airport}
                      isDark={dark}
                      highlightName={mapHighlight}
                      focusNames={selectedDay}
                    />
                  </div>
                </div>
              </div>
            );
          })()}

          {/* ── Card Detail Modal ── */}
          {activeCard && (
            <div className="fade-up" style={{
              position: 'absolute', top: 0, left: 0, right: 0, bottom: 0,
              background: dark ? 'rgba(10, 15, 24, 0.88)' : 'rgba(250, 248, 245, 0.88)',
              backdropFilter: 'blur(14px)', zIndex: 110,
              display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 40
            }}>
              <div style={{
                background: t.surfaceHi, border: `1px solid ${t.borderHi}`, borderRadius: 24,
                padding: '32px 32px 40px', maxWidth: 650, width: '100%', maxHeight: '85vh', overflowY: 'auto',
                boxShadow: `0 24px 60px ${dark ? 'rgba(0,0,0,0.6)' : 'rgba(0,0,0,0.1)'}`, position: 'relative'
              }}>
                <button onClick={() => { setActiveCard(null); setMapHighlight(null); }} style={{ position: 'absolute', top: 24, right: 24, background: dark ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.05)', border: 'none', color: t.muted, cursor: 'pointer', padding: 8, borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center', transition: 'all 0.2s' }} onMouseEnter={e => e.currentTarget.style.background = dark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.1)'} onMouseLeave={e => e.currentTarget.style.background = dark ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.05)'}>
                  <Icons.X size={18} />
                </button>

                <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 24 }}>
                  <div style={{
                    background: activeCard === 'fetch_flights' ? t.accentGlow : activeCard === 'fetch_hotels' ? `${t.amber}22` : `${t.green}22`,
                    color: activeCard === 'fetch_flights' ? t.accent : activeCard === 'fetch_hotels' ? t.amber : t.green,
                    padding: 10, borderRadius: 12
                  }}>
                     {activeCard === 'fetch_flights' ? <Icons.Flight size={24} /> : activeCard === 'fetch_hotels' ? <Icons.Hotel size={24} /> : <Icons.Sun size={24} />}
                  </div>
                  <h2 style={{ fontSize: 24, fontWeight: 700, color: t.text, margin: 0 }}>
                    {{ fetch_flights: 'Flights', fetch_hotels: 'Accommodations', fetch_weather: 'Environment & Weather' }[activeCard] || activeCard} Details
                  </h2>
                </div>
                <div style={{ color: t.text, fontSize: 14, lineHeight: 1.7 }}>
                  {(() => {
                    const isCacheHit = agentState?.cache_status && agentState.cache_status.toLowerCase() === 'hit';
                    const cacheAnswer = agentState?.cache_answer;
                    let rawData = agentState?.planner_task_results?.[activeCard]
                      || agentState?.final_plan?.[activeCard]
                      || agentState?.planner_structured_results?.[activeCard]
                      || (activeCard === 'fetch_weather' ? agentState?.trip_context : null);

                    const extractCacheSection = (text, card) => {
                      const labels = {
                        fetch_flights: ['flights', 'flight', 'airfare', 'טיסות', 'טיסה', 'aviation', 'airline', 'depart', 'return'],
                        fetch_hotels: ['hotels', 'hotel', 'accommodations', 'stay', 'lodging', 'מלונות', 'מלון', 'לינה'],
                        fetch_weather: ['weather', 'climate', 'forecast', 'environment', 'context', 'סביבה', 'מזג אוויר', 'activities', 'experience', 'restaurants', 'transport', 'events', 'attractions', 'itinerary', 'plan', 'budget']
                      };

                      const target = labels[card] || [];
                      const lines = String(text).split(/\r?\n/);
                      let capturing = false;
                      let buffer = [];
                      let captureMode = null;
                      let captureLevel = 0;

                      for (let i = 0; i < lines.length; i++) {
                        const line = lines[i];

                        const headingMatch = line.match(/^(#{1,6})\s+(.*)$/);
                        if (headingMatch) {
                          const level = headingMatch[1].length;
                          const title = headingMatch[2].toLowerCase();

                          if (target.some(lbl => title.includes(lbl))) {
                            capturing = true;
                            captureMode = 'header';
                            captureLevel = level;
                            buffer = [];
                            continue;
                          } else if (capturing && captureMode === 'header' && level <= captureLevel) {
                            break;
                          } else if (capturing && captureMode === 'bold') {
                            break;
                          }
                        }

                        const boldMatch = line.match(/^\s*[-*]?\s*\*\*([^*]+)\*\*\s*:?/);
                        if (boldMatch && !headingMatch) {
                          const boldText = boldMatch[1].toLowerCase();

                          if (!capturing && target.some(lbl => boldText.includes(lbl))) {
                            capturing = true;
                            captureMode = 'bold';
                            buffer = [];
                          } else if (capturing && captureMode === 'bold') {
                            if (!target.some(lbl => boldText.includes(lbl))) {
                              break;
                            }
                          }
                        }

                        if (capturing) {
                          buffer.push(line);
                        }
                      }

                      if (buffer.length === 0) {
                        for (let i = 0; i < lines.length; i++) {
                          const normalized = lines[i].toLowerCase();
                          if (target.some(lbl => normalized.includes(lbl))) {
                            for (let j = i; j < lines.length; j++) {
                              if (lines[j].trim() === '' && lines[j+1] && lines[j+1].trim() === '') break;
                              buffer.push(lines[j]);
                            }
                            break;
                          }
                        }
                      }

                      if (buffer.length > 0) return buffer.join('\n').trim();
                      return null;
                    };

                    if (!rawData && isCacheHit && typeof cacheAnswer === 'string') {
                      rawData = extractCacheSection(cacheAnswer, activeCard);
                    }

                    if (!rawData) return <div style={{ padding: 20, textAlign: 'center', color: t.muted, background: t.surface, borderRadius: 16, border: `1px dashed ${t.border}` }}>No detailed information available yet.</div>;

                    // --- 🌟 מנוע העיצוב החדש והסקסי למאמרים (Cache Hits) 🌟 ---
                    const renderCacheString = (text) => {
                      const lines = text.split('\n');
                      const elements = [];
                      let listBuffer = [];

                      const flushList = () => {
                        if (listBuffer.length > 0) {
                          elements.push(
                            <div className="sexy-list" key={`list-${elements.length}`} style={{ marginBottom: '16px' }}>
                              {listBuffer.map((item, idx) => {
                                const parts = item.split(/(\*\*.*?\*\*|\$\d+(?:\.\d{2})?(?:\/night)?)/g);
                                return (
                                  <div key={idx} className="sexy-list-item">
                                    <span className="sexy-list-item-title">
                                      {parts.map((part, pIdx) => {
                                        if (part.startsWith('$')) return <span key={pIdx} style={{color: t.green, fontWeight: 800}}>{part}</span>;
                                        if (part.startsWith('**') && part.endsWith('**')) return <strong key={pIdx} style={{color: t.text, fontWeight: 700}}>{part.slice(2, -2)}</strong>;
                                        return part;
                                      })}
                                    </span>
                                  </div>
                                );
                              })}
                            </div>
                          );
                          listBuffer = [];
                        }
                      };

                      lines.forEach((line, index) => {
                        const trimmed = line.trim();
                        if (!trimmed) {
                          flushList();
                          return;
                        }

                        // זיהוי רשימות
                        if (trimmed.match(/^[-*]\s+/) || trimmed.match(/^\d+\.\s+/)) {
                          listBuffer.push(trimmed.replace(/^[-*]\s+/, '').replace(/^\d+\.\s+/, ''));
                        } else {
                          flushList();
                          if (trimmed.startsWith('### ')) {
                            elements.push(<h3 key={index} style={{ fontSize: 16, fontWeight: 600, margin: '16px 0 8px', color: t.text }}>{trimmed.replace(/^###\s+/, '').replace(/\*\*/g, '')}</h3>);
                          } else if (trimmed.startsWith('## ')) {
                            elements.push(<h2 key={index} style={{ fontSize: 18, fontWeight: 700, margin: '20px 0 10px', color: t.accent }}>{trimmed.replace(/^##\s+/, '').replace(/\*\*/g, '')}</h2>);
                          } else if (trimmed.startsWith('# ')) {
                            elements.push(<h1 key={index} style={{ fontSize: 22, fontWeight: 800, margin: '24px 0 12px', color: t.text }}>{trimmed.replace(/^#\s+/, '').replace(/\*\*/g, '')}</h1>);
                          } else {
                            if (trimmed.match(/^\*\*.*?\*\*\s*$/) || trimmed.match(/^\*\*.*?\*\*:/)) {
                                elements.push(<div key={index} style={{ fontSize: 15, fontWeight: 700, margin: '16px 0 6px', color: t.accent }}>{trimmed.replace(/\*\*/g, '')}</div>);
                            } else {
                                elements.push(<div key={index} style={{ fontSize: 14.5, color: t.text, lineHeight: 1.6, marginBottom: '8px' }}>
                                  {trimmed.split(/(\*\*.*?\*\*|\$\d+(?:\.\d{2})?(?:\/night)?)/g).map((part, pIdx) => {
                                    if (part.startsWith('$')) return <span key={pIdx} style={{color: t.green, fontWeight: 800}}>{part}</span>;
                                    if (part.startsWith('**') && part.endsWith('**')) return <strong key={pIdx} style={{color: t.text}}>{part.slice(2, -2)}</strong>;
                                    return part;
                                  })}
                                </div>);
                            }
                          }
                        }
                      });
                      flushList();
                      return <>{elements}</>;
                    };
                    // --------------------------------------------------------

                    let data = rawData;

                    // כאן אנחנו משתמשים במנוע החדש שלנו לטקסט!
                    if (typeof rawData === 'string') {
                      try {
                        data = JSON.parse(rawData);
                      } catch {
                        // אם זה טקסט רגיל (ולא JSON נקי) -> הפעל את העיצוב המודרני:
                        return <div className="cache-modal-md">{renderCacheString(rawData)}</div>;
                      }
                    }

                    // פונקציה שהופכת רשימות של טקסט ל"כרטיסיות" מתוך JSON נקי (Miss)
                    const renderValue = (k, v) => {
                      if (v === null || v === undefined || String(v).trim() === '') {
                        return <span style={{ color: t.muted, opacity: 0.5 }}>—</span>;
                      }
                      if (k.toLowerCase() === 'price' && typeof v === 'number') {
                        return <span style={{ color: t.green, fontWeight: 700 }}>${v}</span>;
                      }
                      if (typeof v === 'object') return JSON.stringify(v);

                      const strVal = String(v).trim();

                      // בדיקה אם הטקסט מכיל רשימה (נקודות, מקפים וכו')
                      if (strVal.includes('\n- ') || strVal.includes('\n* ') || strVal.startsWith('- ') || strVal.startsWith('* ')) {
                        const lines = strVal.split('\n').filter(l => l.trim());
                        return (
                          <div className="sexy-list">
                            {lines.map((line, idx) => {
                              const cleanLine = line.replace(/^[-*]\s*/, '').trim();
                              if (!cleanLine) return null;

                              const parts = cleanLine.split(/(\$\d+(?:\.\d{2})?(?:\/night)?)/);

                              return (
                                <div key={idx} className="sexy-list-item">
                                  <span className="sexy-list-item-title">
                                    {parts.map((part, pIdx) => part.startsWith('$') ? <span key={pIdx} style={{color: t.green, fontWeight: 800}}>{part}</span> : part)}
                                  </span>
                                </div>
                              );
                            })}
                          </div>
                        );
                      }
                      return <div style={{ whiteSpace: 'pre-wrap', lineHeight: 1.6, marginTop: '4px', fontSize: '14.5px' }}>{strVal}</div>;
                    };

                    if (Array.isArray(data)) {
                      return (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                          {data.map((item, i) => (
                            <div key={i} style={{ padding: '20px', display: 'flex', flexWrap: 'wrap', gap: '20px 32px', background: t.surface, border: `1px solid ${t.border}`, borderRadius: 16 }}>
                              {typeof item === 'object' && item !== null ? (
                                Object.entries(item).map(([k, v]) => (
                                  <div key={k} style={{ display: 'flex', flexDirection: 'column', flex: '1 1 200px' }}>
                                    <span style={{ fontSize: 11, textTransform: 'uppercase', color: t.muted, fontWeight: 700, letterSpacing: '0.05em', marginBottom: 4 }}>
                                      {k.replace(/_/g, ' ')}
                                    </span>
                                    <span style={{ fontSize: 15, fontWeight: 600, color: t.text, whiteSpace: 'pre-wrap', lineHeight: 1.5 }}>
                                      {renderValue(k, v)}
                                    </span>
                                  </div>
                                ))
                              ) : (
                                <span style={{ color: t.text }}>{String(item)}</span>
                              )}
                            </div>
                          ))}
                        </div>
                      );
                    }

                    if (typeof data === 'object' && data !== null) {
                      return (
                        <div style={{ background: t.surface, border: `1px solid ${t.border}`, borderRadius: 16, padding: '20px', display: 'flex', flexWrap: 'wrap', gap: '20px 32px' }}>
                          {Object.entries(data).map(([k, v]) => (
                            <div key={k} style={{ display: 'flex', flexDirection: 'column', flex: '1 1 200px' }}>
                              <span style={{ fontSize: 11, textTransform: 'uppercase', color: t.muted, fontWeight: 700, letterSpacing: '0.05em', marginBottom: 4 }}>
                                {k.replace(/_/g, ' ')}
                              </span>
                              <span style={{ fontSize: 15, fontWeight: 600, color: t.text, whiteSpace: 'pre-wrap', lineHeight: 1.5 }}>
                                {renderValue(k, v)}
                              </span>
                            </div>
                          ))}
                        </div>
                      );
                    }

                    return <div style={{ whiteSpace: 'pre-wrap', fontFamily: 'monospace', fontSize: 14, background: t.surface, padding: 20, borderRadius: 16 }}>{String(data)}</div>;
                  })()}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* ── Log Overlay ────────────────────────────────────────────────── */}
      {logsOpen && (
        <div style={{
          position: 'fixed', inset: 0, zIndex: 900,
          background: 'rgba(10,15,30,0.92)',
          backdropFilter: 'blur(6px)',
          display: 'flex', flexDirection: 'column',
          padding: '24px 32px',
        }}>
          {/* Header */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 16 }}>
            <span style={{ color: '#38bdf8', fontFamily: 'monospace', fontWeight: 700, fontSize: 15, letterSpacing: '0.08em' }}>
              🖥 BACKEND LOGS
            </span>
            <span style={{ color: '#475569', fontFamily: 'monospace', fontSize: 12 }}>{logLines.length} lines</span>
            <div style={{ flex: 1 }} />
            <button
              onClick={() => setLogLines([])}
              style={{ background: 'transparent', border: '1px solid #334155', color: '#64748b', borderRadius: 6, padding: '3px 12px', cursor: 'pointer', fontSize: 12, fontFamily: 'monospace' }}
            >clear</button>
            <button
              onClick={() => setLogsOpen(false)}
              style={{ background: '#334155', border: 'none', color: '#e2e8f0', borderRadius: 6, padding: '3px 14px', cursor: 'pointer', fontSize: 13, fontFamily: 'monospace' }}
            >✕ close</button>
          </div>

          {/* Log lines */}
          <div style={{
            flex: 1, overflowY: 'auto',
            background: '#070c18',
            borderRadius: 12,
            border: '1px solid #1e293b',
            padding: '12px 16px',
            fontFamily: 'monospace', fontSize: 12,
          }}>
            {logLines.length === 0 && (
              <div style={{ color: '#475569', padding: 8 }}>Waiting for backend activity...</div>
            )}
            {logLines.map((line, i) => {
              const lvl = (line.level || '').toUpperCase();
              const color = lvl === 'ERROR' ? '#f87171'
                : lvl === 'WARNING'  ? '#fbbf24'
                : lvl === 'DEBUG'    ? '#6b7280'
                : '#7dd3fc';
              return (
                <div key={i} style={{ display: 'flex', gap: 10, marginBottom: 3, lineHeight: '1.6' }}>
                  <span style={{ color: '#334155', flexShrink: 0, minWidth: 64 }}>{line.time}</span>
                  <span style={{ color, flexShrink: 0, minWidth: 60, fontWeight: 600 }}>{lvl}</span>
                  <span style={{ color: '#818cf8', flexShrink: 0, minWidth: 140 }}>{line.name}</span>
                  <span style={{ color: '#cbd5e1', wordBreak: 'break-all' }}>{line.message}</span>
                </div>
              );
            })}
            <div ref={logsEndRef} />
          </div>
        </div>
      )}

      {/* ── Toast (Epic 3 — optimistic-UI rollback / error feedback) ── */}
      {toast && (
        <div
          role="status"
          aria-live="polite"
          onClick={() => setToast(null)}
          style={{
            position: 'fixed', bottom: 24, left: '50%', transform: 'translateX(-50%)',
            zIndex: 4000, maxWidth: 420, padding: '12px 18px', borderRadius: 12, cursor: 'pointer',
            fontSize: 13.5, fontWeight: 600, color: '#fff', fontFamily: "'Outfit', sans-serif",
            background: toast.kind === 'error' ? 'rgba(185, 28, 28, 0.96)' : 'rgba(2, 132, 199, 0.96)',
            boxShadow: '0 8px 28px rgba(0,0,0,0.35)', backdropFilter: 'blur(8px)',
            display: 'flex', alignItems: 'center', gap: 10,
          }}
        >
          <span>{toast.kind === 'error' ? '⚠️' : 'ℹ️'}</span>
          <span>{toast.msg}</span>
        </div>
      )}
    </>
    </GoogleOAuthProvider>
  );
}
