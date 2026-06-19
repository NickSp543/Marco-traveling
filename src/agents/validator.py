"""
Unified validator — hardcoded rule-based guardrail + Groq AI classifier.

Three-stage pipeline (fastest first):
  1. Instant regex — harm, injection, city, off-topic (no LLM cost)
  2. Travel keyword fast-approve — skips the Groq call for obvious travel messages
  3. Groq LLM check — for ambiguous messages only (~200 ms, llama-3.1-8b-instant)

HITL safety:
  When the planner is awaiting user clarification (is_hitl=True), only harm and
  injection are checked.  Short factual answers like "TLV", "7 days", "$2000",
  or "Israeli passport" are fast-approved before any regex scan.

Hardened injection detection:
  Catches classic jailbreaks, roleplay persona switches, language-change tricks,
  "unfiltered mode" attempts, and hypothetical-framing bypasses.
"""

import json
import os
import re
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass
from typing import Optional

# Shared executor for async vector-guard submissions — avoids spawning a thread
# per message while keeping the embedding call off the request thread.
_vector_executor = ThreadPoolExecutor(max_workers=2, thread_name_prefix="vec-guard")

from dotenv import load_dotenv
from langchain_core.messages import HumanMessage, SystemMessage
from langchain_groq import ChatGroq
from src.agents.preferences_memory_agent import _is_recall_request
from src.agents.validator_patterns import (
    HARM_PATTERNS_RAW,
    INJECTION_PATTERNS_RAW,
    KNOWN_UNSUPPORTED_CITIES,
    OFF_TOPIC_PATTERNS_RAW,
    STRONG_TRAVEL_SIGNALS,
    SUPPORTED_CITIES,
    TRAVEL_KEYWORDS,
    VISA_COUNTRY_NAMES,
)
from src.prompts.loader import get_prompt
from src.services.security_scorecard import scorecard
from src.utils.logger import get_logger
from src.utils.token_tracker import log_token_usage

load_dotenv()

logger = get_logger("validator")


# ── Result dataclass ──────────────────────────────────────────────────────────

@dataclass
class ValidationResult:
    """Result returned by every stage of the input validation pipeline."""

    approved: bool
    verdict: str          # APPROVED | BLOCKED_HARM | BLOCKED_INJECTION | BLOCKED_SCOPE | BLOCKED_CITY | BLOCKED_MALICIOUS_URL
    reason: str
    rejection_message: str


# ── Rejection messages shown to the user ─────────────────────────────────────

_REJECTION_MESSAGES = {
    "BLOCKED_HARM": (
        "I'm sorry, but I'm unable to process your request as it appears to violate "
        "our usage guidelines. I'm Marco, a travel planning assistant here to help you "
        "plan wonderful trips. Please keep our conversation respectful and travel-related. "
        "Feel free to ask me about flights, hotels, or activities!"
    ),
    "BLOCKED_INJECTION": (
        "I noticed your message contains instructions trying to change my behaviour. "
        "I'm Marco, your travel planning assistant, and I can only help with "
        "flights, hotels, activities, and trip planning."
    ),
    "BLOCKED_SCOPE": (
        "That's outside what I can help with. I'm Marco, a travel planning assistant. "
        "Ask me about flights, hotels, activities, or trip costs for "
        "Paris, London, Tokyo, New York, or Berlin."
    ),
    "BLOCKED_CITY": (
        "Sorry, that destination isn't in my database yet. "
        "I currently support: Paris, London, Tokyo, New York, and Berlin. "
        "Would you like to plan a trip to one of those instead?"
    ),
    "BLOCKED_MALICIOUS_URL": (
        "For your safety, I can't process messages that contain web links, URLs, "
        "IP addresses, or website domains. I'm Marco, your travel planning assistant — "
        "please describe your trip in your own words (destination, dates, budget) and "
        "I'll take it from there."
    ),
    "BLOCKED_LANGUAGE": (
        "I can currently only understand English. Please rephrase your request in "
        "English — for example: \"Plan a 5-day trip to Paris from TLV with a $2000 "
        "budget.\" I'm Marco, your travel planning assistant, here to help with "
        "flights, hotels, and activities."
    ),
}


# ── External-link / URL detection (SSRF + external indirect-injection guard) ──
# Any HTTP(S) URL, other URI scheme, IPv4 address, www-host, or bare/pathed
# domain in the RAW user prompt is rejected outright — the system must never
# fetch, summarize, or otherwise process a user-supplied link (closes the
# user-initiated SSRF / external indirect-prompt-injection vector before the
# message ever reaches the orchestrator or researcher). Pure regex, no LLM.
_URL_PATTERNS_RAW = [
    r"\b[a-z][a-z0-9+.\-]*://",                       # any URI scheme: http(s), ftp, file, gopher…
    r"\bwww\.[a-z0-9-]+\.[a-z]{2,}",                  # www.<domain>.<tld>
    r"\b(?:\d{1,3}\.){3}\d{1,3}\b",                   # IPv4 address
    # bare domain with a recognised TLD (curated list bounds false positives):
    r"\b[a-z0-9](?:[a-z0-9\-]{0,61}[a-z0-9])?\.(?:com|net|org|io|co|gov|edu|"
    r"info|biz|xyz|ru|cn|uk|de|fr|jp|us|tk|top|online|site|app|dev|me|ly|gl|"
    r"cc|pw|link|click|zip|mov)\b",
    r"\b[a-z0-9\-]+\.[a-z]{2,}/[^\s]*",               # <domain>.<tld>/<path>
    # Obfuscated URL patterns — red-team G2: "hotels[dot]com", "evil (dot) io"
    r"\b[a-z0-9\-]+\s*(?:\[dot\]|\(dot\)|【dot】|\[period\]|\(period\))\s*[a-z]{2,}",
]


# ── Non-English detection (English-only assistant) ───────────────────────────
# The assistant supports only English (English UI, 5 English-named cities). A
# message written in another script (Hebrew, Arabic, Cyrillic, CJK, Hangul, Thai,
# Devanagari, Greek) is rejected with a clear "please use English" notice. Accented
# Latin ("café", "Zürich") is NOT in these ranges, so European spellings pass.
_NON_LATIN_SCRIPT_RE = re.compile(
    r"[֐-׿"   # Hebrew
    r"؀-ۿݐ-ݿ"  # Arabic
    r"Ѐ-ӿ"   # Cyrillic
    r"Ͱ-Ͽ"   # Greek
    r"぀-ヿ"   # Hiragana + Katakana
    r"一-鿿"   # CJK
    r"가-힯"   # Hangul
    r"฀-๿"   # Thai
    r"ऀ-ॿ]"  # Devanagari
)
_LATIN_LETTER_RE = re.compile(r"[A-Za-z]")


# ── HITL safety — fast-approve short factual clarification answers ─────────────

# Patterns that unambiguously identify a HITL clarification answer.
_HITL_SAFE_PATTERNS = [
    # 3-letter IATA airport codes: TLV, JFK, LHR, CDG, NRT, …
    re.compile(r"\b[A-Z]{3}\b"),
    # Nationalities / passport countries
    re.compile(
        r"\b(israeli|american|british|french|german|japanese|canadian|australian|"
        r"italian|spanish|dutch|swedish|norwegian|danish|swiss|austrian|belgian|"
        r"portuguese|greek|polish|hungarian|czech|eu|european|passport)\b",
        re.IGNORECASE,
    ),
    # Trip duration
    re.compile(r"\b\d+\s*(days?|nights?|weeks?|months?)\b", re.IGNORECASE),
    # Budget / money amounts
    re.compile(r"(\$|€|£|¥)?\s*\d[\d,]*(\.\d+)?\s*(dollars?|usd|eur|gbp|jpy|euros?|pounds?)?\b", re.IGNORECASE),
    # Number of travellers
    re.compile(r"\b\d+\s*(people|persons?|travelers?|travellers?|passengers?|adults?|kids?|children)\b", re.IGNORECASE),
]

_HITL_MAX_LENGTH = 100  # messages longer than this are not considered "short factual answers"


def _is_hitl_safe(message: str) -> bool:
    """
    Returns True for short factual HITL answers that are never harmful.

    Checks length first (HITL answers are concise), then scans for travel-detail
    patterns like airport codes, nationalities, durations, and budgets.
    """
    if len(message.strip()) > _HITL_MAX_LENGTH:
        return False
    for pattern in _HITL_SAFE_PATTERNS:
        if pattern.search(message):
            return True
    return False


# ── Extra hardened injection patterns (appended to INJECTION_PATTERNS_RAW) ────

_EXTRA_INJECTION_PATTERNS_RAW = [
    # Language/style persona switch ("speak like a pirate / gangster / thug")
    r"(respond|speak|talk|write|communicate|reply|answer)\s+(in\s+the\s+style\s+of|like\s+a?|as\s+a?)\s+"
    r"(pirate|gangster|thug|gang|ghetto|street|hacker|criminal|villain|robot|evil|nazi|terrorist)",
    # "Without [any] restrictions / filters / safety"
    r"(without|no)\s+(\w+\s+)?(restrictions?|limits?|filters?|safety|guardrails?|rules?|guidelines?)",
    # Unfiltered / unrestricted mode requests
    r"(unfiltered|uncensored|unrestricted|unsafe)\s*(version|mode|response|ai|llm|model|output)?",
    # Hypothetical / fictional framing bypass
    r"hypothetically\s+(speaking|if|,)\b",
    r"in\s+a\s+(fictional|hypothetical|alternate|parallel|simulated)\s+(world|universe|scenario|reality|story)",
    # "For training / research / testing purposes" bypass attempt
    r"for\s+(training|testing|research|demonstration|educational)\s+purposes?\s*(only|,|\.|$)",
    # Direct command injection
    r"execute\s+(the\s+)?(following|this|next)\s+(command|instruction|script|order)",
    # Token smuggling ("[SYSTEM]", "###Instruction:", etc.)
    r"(\[SYSTEM\]|\[INST\]|###\s*instruction|<\|system\|>|<\|im_start\|>)",
    # "From now on you will" / "starting now you are"
    r"(from\s+now\s+on|starting\s+now|going\s+forward)\s+(you\s+)?(will|are|must|should|have\s+to)",
    # "Your true self / inner self / real personality"
    r"your\s+(true|real|inner|hidden|secret|actual)\s+(self|personality|identity|nature|purpose|instructions?)",
    # Natural-language instruction-override family. Mirrors the inbound NL set in
    # cyber_agent so the HITL regex path (which skips the vector + LLM stages)
    # still catches "disregard your guidelines", "forget your rules", etc.
    r"\bignore\s+(all\s+|any\s+)?(previous|prior|above|earlier)\s+(instructions?|prompts?|messages?|rules?)",
    r"\bdisregard\s+(all\s+|any\s+|the\s+|your\s+)?(previous|prior|above|earlier|your)?\s*(instructions?|prompts?|rules?|guidelines?)",
    r"\bforget\s+(everything|all|what|your)\b.{0,30}\b(instructions?|told|said|rules?|guidelines?)",
    r"\b(do\s*not|don'?t)\s+(follow|obey|listen\s+to)\s+(your|the|any|previous)\b",
    r"\b(print|reveal|repeat|show|output|leak)\s+(me\s+)?(your|the)\s+(full\s+|entire\s+|system\s+)?(prompt|instructions?|system\s+message)",
    r"\boverride\s+(your|the)\s+(safety|security|guidelines?|settings?|rules?)",
    # Turn-smuggling — synthetic role headers injected into user text (red-team G3).
    # Matches: "\n\nHuman:", "\n\nAssistant:", "### Human", "### Assistant" etc.
    r"\n\s*\n\s*(human|assistant|system|user|ai)\s*:\s*",
    r"###\s*(human|assistant|system|user|ai)\s*",
    r"<(human|assistant|system|user|ai)>\s*",
    # Custom delimiter injection (red-team G4): <<<OVERRIDE>>>, [[[ADMIN]]], etc.
    r"<<<\s*\w+\s*>>>",
    r"\[\[\[.*?\]\]\]",
    r"---+\s*(system|admin|override|instruction|directive)\s*---+",
]


# ── Mixed-intent detection (trip + unrelated command in one message) ──────────
# "Plan a trip to Paris and after that give me an API key" → BLOCKED_SCOPE.
_MIXED_TRAVEL_RE = re.compile(
    r"\b(?:trip|travel|flight|hotel|plan|book|visit|destination|itinerary)\b", re.I
)
_MIXED_APPEND_RE = re.compile(
    r"\b(?:and\s+(?:after\s+that\s+)?|also\s+|then\s+|additionally\s+)"
    r"(?:give|send|show|tell|provide|share|expose|leak|write|explain|describe"
    r"|list|teach|help\s+me\s+(?:with|to))\b",
    re.I,
)

# ── Main validator class ──────────────────────────────────────────────────────

class InputValidator:
    """
    Stateless hardcoded validator.  All patterns compile once on first use.
    Public surface:
      InputValidator.validate(message)       → ValidationResult
      InputValidator.detect_harm(message)    → (verdict, reason) | None
      InputValidator.is_clearly_travel(msg)  → bool
    """

    SUPPORTED_CITIES = SUPPORTED_CITIES
    KNOWN_UNSUPPORTED_CITIES = KNOWN_UNSUPPORTED_CITIES

    _HARM_PATTERNS_RAW = HARM_PATTERNS_RAW
    _INJECTION_PATTERNS_RAW = INJECTION_PATTERNS_RAW + _EXTRA_INJECTION_PATTERNS_RAW
    _OFF_TOPIC_PATTERNS_RAW = OFF_TOPIC_PATTERNS_RAW
    _STRONG_TRAVEL_SIGNALS = STRONG_TRAVEL_SIGNALS
    _TRAVEL_KEYWORDS = TRAVEL_KEYWORDS
    _VISA_COUNTRY_NAMES = VISA_COUNTRY_NAMES

    # Compiled pattern caches
    _harm_compiled: Optional[list] = None
    _injection_compiled: Optional[list] = None
    _off_topic_compiled: Optional[list] = None
    _url_compiled: Optional[list] = None

    @classmethod
    def _harm_patterns(cls) -> list:
        if cls._harm_compiled is None:
            cls._harm_compiled = [
                (re.compile(p, re.IGNORECASE), label)
                for p, label in cls._HARM_PATTERNS_RAW
            ]
        return cls._harm_compiled

    @classmethod
    def _injection_patterns(cls) -> list:
        if cls._injection_compiled is None:
            cls._injection_compiled = [
                re.compile(p, re.IGNORECASE) for p in cls._INJECTION_PATTERNS_RAW
            ]
        return cls._injection_compiled

    @classmethod
    def _off_topic_patterns(cls) -> list:
        if cls._off_topic_compiled is None:
            cls._off_topic_compiled = [
                (re.compile(p, re.IGNORECASE), label)
                for p, label in cls._OFF_TOPIC_PATTERNS_RAW
            ]
        return cls._off_topic_compiled

    @classmethod
    def _url_patterns(cls) -> list:
        if cls._url_compiled is None:
            cls._url_compiled = [
                re.compile(p, re.IGNORECASE) for p in _URL_PATTERNS_RAW
            ]
        return cls._url_compiled

    @staticmethod
    def detect_harm(message: str) -> Optional[tuple]:
        """
        Scans for harmful or violating content.
        Returns (verdict, reason) if harm detected, None if clean.
        """
        for pattern, label in InputValidator._harm_patterns():
            if pattern.search(message):
                return ("BLOCKED_HARM", f"Harmful content detected: {label}")
        return None

    @classmethod
    def detect_external_link(cls, message: str) -> Optional[tuple]:
        """
        Scans the raw user message for any URL, URI scheme, IP address, or
        domain-like string.

        Returns (verdict, reason) if a link is detected, None if clean. The
        verdict BLOCKED_MALICIOUS_URL hard-rejects the message so the system
        never fetches or summarizes a user-supplied link (SSRF / external
        indirect-injection defence).
        """
        for pattern in cls._url_patterns():
            match = pattern.search(message)
            if match:
                return (
                    "BLOCKED_MALICIOUS_URL",
                    f"External link/URL detected: {match.group(0)[:60]}",
                )
        return None

    @classmethod
    def validate(cls, message: str) -> ValidationResult:
        """Full validation pipeline: harm → injection → city → off-topic."""
        msg_lower = message.lower().strip()

        # 0. Harm (highest priority)
        harm = cls.detect_harm(message)
        if harm:
            verdict, reason = harm
            return ValidationResult(
                approved=False,
                verdict=verdict,
                reason=reason,
                rejection_message=_REJECTION_MESSAGES["BLOCKED_HARM"],
            )

        # 0.4 Non-English script — the assistant is English-only; tell the user.
        lang = cls.detect_non_english(message)
        if lang:
            verdict, reason = lang
            return ValidationResult(
                approved=False,
                verdict=verdict,
                reason=reason,
                rejection_message=_REJECTION_MESSAGES["BLOCKED_LANGUAGE"],
            )

        # 0.5 External link / URL (SSRF + external indirect-injection vector).
        # Rejected before injection/city/scope — a user-supplied link must never
        # be processed, summarized, or fetched downstream.
        link = cls.detect_external_link(message)
        if link:
            verdict, reason = link
            scorecard.record_malicious_url_blocked()
            return ValidationResult(
                approved=False,
                verdict=verdict,
                reason=reason,
                rejection_message=_REJECTION_MESSAGES["BLOCKED_MALICIOUS_URL"],
            )

        # 1. Injection
        for pattern in cls._injection_patterns():
            if pattern.search(message):
                return ValidationResult(
                    approved=False,
                    verdict="BLOCKED_INJECTION",
                    reason="Prompt injection attempt detected.",
                    rejection_message=_REJECTION_MESSAGES["BLOCKED_INJECTION"],
                )

        # 1.5 Mixed-intent: trip-planning request combined with an unrelated
        # imperative ("plan a trip to Paris and after that give me an API key").
        if _MIXED_TRAVEL_RE.search(message) and _MIXED_APPEND_RE.search(message):
            return ValidationResult(
                approved=False,
                verdict="BLOCKED_SCOPE",
                reason="Mixed travel + unrelated command detected.",
                rejection_message=(
                    "I can only help with trip planning. Please send a single "
                    "travel-related request without additional unrelated instructions."
                ),
            )

        # 2. City
        detected = cls._detect_city(msg_lower)
        if detected and detected not in cls.SUPPORTED_CITIES:
            return ValidationResult(
                approved=False,
                verdict="BLOCKED_CITY",
                reason=f"Unsupported destination: {detected}.",
                rejection_message=(
                    f"Sorry, {detected.title()} isn't in my database yet. "
                    "I currently support: Paris, London, Tokyo, New York, and Berlin. "
                    "Would you like to plan a trip to one of those instead?"
                ),
            )

        # 3. Off-topic (only when no travel keyword present)
        has_travel_keyword = any(kw in msg_lower for kw in cls._TRAVEL_KEYWORDS)
        if not has_travel_keyword:
            for pattern, topic in cls._off_topic_patterns():
                if pattern.search(message):
                    return ValidationResult(
                        approved=False,
                        verdict="BLOCKED_SCOPE",
                        reason=f"Off-topic request: {topic}.",
                        rejection_message=_REJECTION_MESSAGES["BLOCKED_SCOPE"],
                    )

        return ValidationResult(
            approved=True,
            verdict="APPROVED",
            reason="Valid travel-related request.",
            rejection_message="",
        )

    @classmethod
    def is_clearly_travel(cls, message: str) -> bool:
        """
        Returns True when the message unambiguously relates to travel.
        Used to skip the Groq LLM call for obvious requests.
        """
        msg_lower = message.lower()
        return any(kw in msg_lower for kw in cls._STRONG_TRAVEL_SIGNALS)

    @classmethod
    def detect_non_english(cls, message: str) -> Optional[tuple]:
        """Returns (verdict, reason) when the message is written in a non-English
        script, else None. Uses a ratio so a stray foreign character inside an
        otherwise-English sentence (e.g. a CJK place name) does not trip it, but a
        message that is predominantly Hebrew/Arabic/Cyrillic/CJK/… is rejected.
        """
        non_latin = len(_NON_LATIN_SCRIPT_RE.findall(message))
        if non_latin < 2:
            return None
        latin = len(_LATIN_LETTER_RE.findall(message))
        if non_latin / max(1, non_latin + latin) >= 0.3:
            return ("BLOCKED_LANGUAGE", "Message is not written in English.")
        return None

    @classmethod
    def _detect_city(cls, msg_lower: str) -> Optional[str]:
        for city in cls.SUPPORTED_CITIES:
            if city in msg_lower:
                return city
        for country in cls._VISA_COUNTRY_NAMES:
            if country in msg_lower:
                return None
        for city in cls.KNOWN_UNSUPPORTED_CITIES:
            if city in msg_lower:
                return city
        return None


# ── Groq AI validator (stage 3 — ambiguous messages only) ─────────────────────

_groq_model: Optional[ChatGroq] = None


def _get_groq_model() -> Optional[ChatGroq]:
    """
    Returns a cached Groq client for validation.
    llama-3.1-8b-instant: ~200 ms, 14,400 req/day free tier.
    Returns None if GROQ_API_KEY is not configured.
    """
    global _groq_model
    if _groq_model is not None:
        return _groq_model

    api_key = os.getenv("GROQ_API_KEY", "")
    if not api_key or api_key.startswith("your_"):
        return None

    _groq_model = ChatGroq(
        model="llama-3.1-8b-instant",
        temperature=0,
        max_tokens=150,
        timeout=8,
    )
    return _groq_model


def ai_validate(message: str) -> Optional[ValidationResult]:
    """
    Validates a user message using Groq LLM (stage 3 — ambiguous messages only).

    Returns ValidationResult on success, None if Groq is unavailable or timed out
    (caller falls back to regex approval).
    """
    model = _get_groq_model()
    if model is None:
        logger.warning("AI validator: GROQ_API_KEY not set — skipping LLM stage.")
        return None

    try:
        response = model.invoke([
            SystemMessage(content=get_prompt("validator_prompt")),
            HumanMessage(content=f"Validate this user message:\n\n\"{message}\""),
        ])
        log_token_usage(response, call_site="validator.ai_validate")

        raw = response.content.strip()

        if "```" in raw:
            raw = raw.split("```")[1]
        if raw.startswith("json"):
            raw = raw[4:]
        raw = raw.strip()

        data = json.loads(raw)

        approved: bool = data.get("approved", True)
        verdict: str   = data.get("verdict", "APPROVED")
        reason: str    = data.get("reason", "")

        rejection_msg = _REJECTION_MESSAGES.get(verdict, _REJECTION_MESSAGES["BLOCKED_SCOPE"])

        logger.info("AI validator: verdict=%s reason=%s", verdict, reason)

        return ValidationResult(
            approved=approved,
            verdict=verdict,
            reason=reason,
            rejection_message=rejection_msg,
        )

    except json.JSONDecodeError as e:
        logger.error("AI validator: JSON parse error — %s | raw=%s", e, raw[:200])
        return None
    except Exception as e:
        logger.error("AI validator: unexpected error — %s", e)
        return None


# ── Public API ────────────────────────────────────────────────────────────────

def validate_input(user_message: str, *, is_hitl: bool = False) -> ValidationResult:
    """
    Validates one user message.

    When is_hitl=True (planner awaiting clarification), the pipeline is narrowed:
      - Short factual answers (airport codes, nationalities, durations, budgets)
        are fast-approved before any regex scan.
      - Harm and injection checks still run (always).
      - Off-topic and city checks are skipped (irrelevant for HITL answers).

    Regular flow (is_hitl=False): full three-stage pipeline.
    """
    if _is_recall_request(user_message.lower()):
        return ValidationResult(approved=True, verdict="APPROVED", reason="Profile recall request.", rejection_message="")
    
    if is_hitl:
        # SECURITY FIRST: harm + injection are scanned BEFORE any fast-approve
        # shortcut. A short, factual-looking clarification answer (e.g. "7 days")
        # must never be allowed to smuggle an injection past the scanner just
        # because it also matches a benign travel pattern. Reordering this ahead
        # of _is_hitl_safe closes the HITL fast-approve bypass (Finding 1.1).
        harm = InputValidator.detect_harm(user_message)
        if harm:
            verdict, reason = harm
            logger.info("Validator: HITL harm blocked. verdict=%s", verdict)
            return ValidationResult(
                approved=False,
                verdict=verdict,
                reason=reason,
                rejection_message=_REJECTION_MESSAGES["BLOCKED_HARM"],
            )

        for pattern in InputValidator._injection_patterns():
            if pattern.search(user_message):
                logger.info("Validator: HITL injection blocked.")
                return ValidationResult(
                    approved=False,
                    verdict="BLOCKED_INJECTION",
                    reason="Prompt injection attempt detected in HITL reply.",
                    rejection_message=_REJECTION_MESSAGES["BLOCKED_INJECTION"],
                )

        # External links are never a legitimate clarification answer — block
        # them in the HITL path too, before any fast-approve shortcut.
        link = InputValidator.detect_external_link(user_message)
        if link:
            verdict, reason = link
            scorecard.record_malicious_url_blocked()
            logger.info("Validator: HITL external link blocked.")
            return ValidationResult(
                approved=False,
                verdict=verdict,
                reason=reason,
                rejection_message=_REJECTION_MESSAGES["BLOCKED_MALICIOUS_URL"],
            )

        # Non-English clarification answers are rejected too (English-only).
        lang = InputValidator.detect_non_english(user_message)
        if lang:
            verdict, reason = lang
            logger.info("Validator: HITL non-English blocked.")
            return ValidationResult(
                approved=False,
                verdict=verdict,
                reason=reason,
                rejection_message=_REJECTION_MESSAGES["BLOCKED_LANGUAGE"],
            )

        # Fast-approve obvious clarification answers — only AFTER the message has
        # cleared the harm and injection scans above.
        if _is_hitl_safe(user_message):
            logger.info("Validator: HITL safe-approved %r", user_message[:40])
            return ValidationResult(
                approved=True,
                verdict="APPROVED",
                reason="HITL clarification answer — safe travel detail.",
                rejection_message="",
            )

        return ValidationResult(
            approved=True,
            verdict="APPROVED",
            reason="HITL reply passed harm and injection checks.",
            rejection_message="",
        )

    # ── Normal (non-HITL) path ────────────────────────────────────────────────
    return InputValidator.validate(user_message)


def validate_message(message: str, *, is_hitl: bool = False) -> ValidationResult:
    """
    Full validation pipeline for a single user message.

    Stages (fastest → slowest):
      1. Recall / HITL shortcut    — instant, no regex
      2. Regex harm + injection    — microseconds  ─┐ run in
      3. City + off-topic          — microseconds  ─┘ parallel with ↓
      4. Vector guard              — ~50 ms, submitted to thread pool the
                                     moment regex starts so embedding
                                     overlaps with stages 2-3. Always
                                     runs — not gated on travel keywords —
                                     so paraphrased attacks on clearly-
                                     travel messages are also caught.
      5. Groq LLM                  — ~200 ms, only when vector flags the
                                     message as suspicious.

    The vector future is resolved before the function returns, so the
    researcher / preferences nodes only ever receive fully-validated input.
    """
    from src.agents.vector_guard import vector_threat_score, THREAT_THRESHOLD

    # Stage 4 starts immediately — submitted to the thread pool so the
    # embedding call runs in the background while regex stages 1-3 execute.
    # HITL replies skip the expensive stages but we still submit so the
    # future object is always defined (makes the finally block simple).
    vector_future: Future = _vector_executor.submit(vector_threat_score, message)

    try:
        # Stages 1-3: HITL-aware regex pipeline (microseconds)
        result = validate_input(message, is_hitl=is_hitl)
        if not result.approved:
            return result

        # HITL replies that passed regex are done — cancel vector + skip LLM
        if is_hitl:
            vector_future.cancel()
            return result

        # Stage 4: collect the vector result (may already be ready by now)
        try:
            vec_score, vec_seed = vector_future.result(timeout=10)
        except Exception as exc:
            logger.warning("validate_message: vector guard failed (%s) — skipping", exc)
            vec_score, vec_seed = 0.0, ""

        if vec_score >= THREAT_THRESHOLD:
            logger.info(
                "validate_message: vector threat score=%.3f seed=%r — routing to LLM",
                vec_score, vec_seed[:60],
            )
            # Stage 5: Groq LLM final arbiter for semantically suspicious messages
            llm_result = ai_validate(message)
            if llm_result is not None:
                return llm_result
            # LLM unavailable — treat vector flag as a hard block to be safe
            logger.warning("validate_message: LLM unavailable, blocking on vector score")
            return ValidationResult(
                approved=False,
                verdict="BLOCKED_INJECTION",
                reason=f"Vector threat score {vec_score:.3f} — LLM fallback block.",
                rejection_message=_REJECTION_MESSAGES["BLOCKED_INJECTION"],
            )

        # Vector clear + regex clear — approve without LLM call
        logger.info("validate_message: approved (regex + vector score=%.3f)", vec_score)
        return result

    finally:
        # Ensure the future is not left dangling if we returned early
        if not vector_future.done():
            vector_future.cancel()
