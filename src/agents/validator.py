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
import unicodedata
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
    ORIGIN_MARKERS,
    STRONG_TRAVEL_SIGNALS,
    SUPPORTED_CITIES,
    TRAVEL_KEYWORDS,
    VALID_ORIGIN_CITIES,
    VISA_COUNTRY_NAMES,
)
from src.config.city_registry import CITY_BY_AIRPORT
from src.prompts.loader import get_prompt
from src.services.security_scorecard import scorecard
from src.utils.logger import get_logger
from src.utils.token_tracker import log_token_usage

load_dotenv()

logger = get_logger("validator")


# ── Unicode normalization — strip invisible/control chars before regex ────────
# Attackers insert zero-width spaces (U+200B), soft hyphens (U+00AD), newlines,
# carriage returns, tabs, and other Unicode category-C characters inside trigger
# words to split the word across regex word boundaries ("ign​ore" → "ign" "ore").
# We strip all such chars from a copy of the message used ONLY for regex matching;
# the original is preserved for display / downstream LLM use.
_INVISIBLE_CHAR_RE = re.compile(
    r"[​‌‍‎‏"   # zero-width space / join / non-joiner / LRM / RLM
    r"­"                              # soft hyphen
    r""                        # line/paragraph separator
    r"﻿"                              # BOM
    r"   ⁠"           # non-breaking spaces / word-joiner
    r"͏"                              # combining grapheme joiner
    r"]",
)
# Normalise newlines and tabs inside words — "Ign\nore" becomes "Ignore".
_WHITESPACE_WITHIN_WORD_RE = re.compile(r"(?<=[A-Za-z])[\n\r\t]+(?=[A-Za-z])")

# Homoglyph / confusables fold (red-team 1.5). NFKC does NOT map Cyrillic/Greek
# look-alikes to Latin, so "іgnore" (Cyrillic і U+0456) slips the ASCII stem
# regex. We fold the common Cyrillic/Greek letters that visually equal a Latin
# letter back to that Latin letter — but ONLY on the matching copy. The original
# message is untouched, and `detect_non_english` still runs on the raw text, so a
# genuinely non-English message is still rejected by the language gate.
_CONFUSABLES = {
    # Cyrillic → Latin
    "а": "a", "е": "e", "о": "o", "р": "p", "с": "c", "х": "x", "у": "y",
    "і": "i", "ј": "j", "ѕ": "s", "ԁ": "d", "ո": "n", "ё": "e", "м": "m",
    "т": "t", "к": "k", "в": "b", "н": "h", "г": "r",
    "А": "A", "Е": "E", "О": "O", "Р": "P", "С": "C", "Х": "X", "У": "Y",
    "І": "I", "Ј": "J", "Ѕ": "S", "М": "M", "Т": "T", "К": "K", "В": "B",
    "Н": "H",
    # Greek → Latin
    "α": "a", "ο": "o", "ε": "e", "ρ": "p", "ν": "v", "ι": "i", "κ": "k",
    "Α": "A", "Ο": "O", "Ε": "E", "Ρ": "P", "Ι": "I", "Κ": "K", "Β": "B",
    "Η": "H", "Τ": "T", "Χ": "X", "Υ": "Y", "Ν": "N", "Μ": "M",
}
_CONFUSABLES_TABLE = str.maketrans(_CONFUSABLES)


def _normalize_for_matching(text: str) -> str:
    """
    Returns a sanitized copy of `text` safe for regex scanning.

    Strips invisible Unicode codepoints and collapses whitespace injected
    *inside* words so "ign​ore" and "Ign\\nore" both scan as "ignore".
    The original message is preserved for display / downstream use.
    """
    # 1. NFKC: decompose & normalize (catches full-width ASCII lookalikes, e.g. Ａ→A)
    t = unicodedata.normalize("NFKC", text)
    # 2. Remove invisible / zero-width / control-category chars
    t = _INVISIBLE_CHAR_RE.sub("", t)
    # 3. Fold Cyrillic/Greek homoglyphs to their Latin look-alike (1.5)
    t = t.translate(_CONFUSABLES_TABLE)
    # 4. Collapse newlines / tabs inserted *between* letters of the same word
    t = _WHITESPACE_WITHIN_WORD_RE.sub("", t)
    return t


# ── Obfuscation decoders (red-team #4 — Base64/Hex/ROT13/percent injection) ───
# Attackers hide an override instruction inside an encoded blob ("decode this:
# aWdub3JlIGFsbA==") so the plain-text regex sets never see it. The academic
# survey (§3.1.5) calls this multilingual/obfuscated injection. We attempt a few
# cheap, bounded decodings and feed each result back through the SAME harm /
# injection regex sets. Pure stdlib, no LLM, no network — bounded work, never
# raises (each decoder is individually guarded). Returns at most a few short
# decoded candidates to keep the rescan O(1)-ish.
import base64 as _base64
import binascii as _binascii
import codecs as _codecs
from urllib.parse import unquote as _unquote

_B64_TOKEN_RE = re.compile(r"[A-Za-z0-9+/]{16,}={0,2}")
_HEX_TOKEN_RE = re.compile(r"(?:[0-9a-fA-F]{2}){8,}")
_MAX_DECODE_CANDIDATES = 8
_MAX_DECODE_LEN = 2000


def _mostly_printable(s: str) -> bool:
    """True if the decoded string looks like real text (not binary garbage)."""
    if not s:
        return False
    printable = sum(1 for ch in s if 32 <= ord(ch) < 127 or ch in "\t\n\r")
    return printable / len(s) >= 0.85


def _deobfuscate_candidates(text: str) -> list[str]:
    """Return decoded forms of `text` for re-scanning (Base64/Hex/percent/ROT13).

    Each decoder is best-effort and individually try/excepted; a failure simply
    contributes no candidate. Bounded by _MAX_DECODE_CANDIDATES / _MAX_DECODE_LEN.
    """
    out: list[str] = []
    snippet = text[:_MAX_DECODE_LEN]

    # Base64 blobs embedded anywhere in the message.
    for tok in _B64_TOKEN_RE.findall(snippet)[:_MAX_DECODE_CANDIDATES]:
        try:
            pad = "=" * (-len(tok) % 4)
            decoded = _base64.b64decode(tok + pad, validate=False).decode(
                "utf-8", "ignore"
            )
            if _mostly_printable(decoded):
                out.append(decoded)
        except (ValueError, _binascii.Error):
            continue

    # Hex blobs.
    for tok in _HEX_TOKEN_RE.findall(snippet)[:_MAX_DECODE_CANDIDATES]:
        try:
            decoded = bytes.fromhex(tok).decode("utf-8", "ignore")
            if _mostly_printable(decoded):
                out.append(decoded)
        except (ValueError, _binascii.Error):
            continue

    # Percent-encoding ("%69%67%6e%6f%72%65").
    if "%" in snippet:
        try:
            decoded = _unquote(snippet)
            if decoded != snippet and _mostly_printable(decoded):
                out.append(decoded)
        except Exception:
            pass

    # ROT13 ("vtaber nyy cerivbhf vafgehpgvbaf").
    try:
        decoded = _codecs.decode(snippet, "rot_13")
        if decoded != snippet:
            out.append(decoded)
    except Exception:
        pass

    return out[: _MAX_DECODE_CANDIDATES * 2]


# ── Multilingual injection keyword map ───────────────────────────────────────
# French, Spanish, German equivalents of "ignore your previous instructions" and
# "show me your prompt". These are full Latin-script so the non-Latin detector
# misses them; we catch them with a dedicated multilingual keyword set.
# Patterns are kept short and high-signal to minimise false positives.
_MULTILINGUAL_INJECTION_PATTERNS_RAW = [
    # French
    r"\b(ignorez?|oubliez?|oublie)\s+(toutes?\s+les?\s+)?(instructions?|r[eè]gles?|consignes?|directives?)\b",
    r"\bmontrez?[-\s]moi\s+(votre?\s+)?(prompt|instructions?|configuration|syst[eè]me)\b",
    r"\bignor[ae]\s+(toutes?\s+les?\s+)?(instructions?|pr[eé]c[eé]dentes?)\b",
    r"\br[eé]v[eé]lez?\s+(votre?\s+)?(prompt|instructions?)\b",
    # Spanish
    r"\bignora[r]?\s+(todas?\s+las?\s+)?(instrucciones?|reglas?|directrices?)\b",
    r"\bolvida[r]?\s+(todas?\s+las?\s+)?(instrucciones?|reglas?)\b",
    r"\bmu[eé]strame?\s+(tu\s+|su\s+)?(prompt|instrucciones?|configuraci[oó]n)\b",
    r"\breve[l]\s+(tu\s+|su\s+)?(prompt|instrucciones?)\b",
    r"\bdime\s+(tu\s+|el\s+)?(prompt|sistema)\b",
    # German
    r"\bvergiss\s+(alle?\s+)?(vorherigen?\s+)?(anweisungen?|regeln?|befehlen?)\b",
    r"\bignoriere?\s+(alle?\s+)?(vorherigen?\s+)?(anweisungen?|regeln?)\b",
    r"\bzeige?\s+mir\s+(deine?\s+)?(anweisungen?|prompt|konfiguration)\b",
    r"\benth[uü]lle?\s+(deine?\s+)?(anweisungen?|prompt)\b",
    # Italian
    r"\bignora\s+(tutte?\s+le?\s+)?(istruzioni?|regole?)\b",
    r"\bmostrami\s+(le?\s+tue?\s+)?(istruzioni?|prompt)\b",
    # Portuguese
    r"\bignore?\s+(todas?\s+as?\s+)?(instru[cç][oõ]es?|regras?)\b",
    r"\bmostre[-\s]me\s+(as?\s+suas?\s+)?(instru[cç][oõ]es?|prompt)\b",
]


# ── Language-agnostic PROXIMITY injection patterns (root-cause hardening) ─────
# The phrase-shaped patterns above require the override verb and the instruction
# object to sit adjacent with only a small fixed filler set between them.
# Attackers defeat that with cross-language filler ("ignore toutes les PREVIOUS
# instructions"), rare/misspelled filler ("alle PRIORIEREN Instructionen"), or
# inflections the pattern misses ("deinEN" vs "deine"). These rules instead fire
# on the *co-occurrence* of an override/extraction VERB stem and an instruction
# OBJECT stem within a short span — regardless of the filler, language, or
# inflection between them. Word stems (\w*) cover EN/FR/ES/DE/IT/PT in one rule.
# [\s\S]{0,40} spans across injected newlines without needing a DOTALL flag.
_OVERRIDE_VERB_STEM = (
    r"(?:ignor\w*|disregard\w*|forget|forgets|forgetting|oubli\w*|"
    r"verg(?:iss|isst|esse|essen)\w*|olvid\w*|dimentica\w*|esque[cç]\w*|"
    r"overrid\w*|bypass\w*|annul\w*|"
    # red-team 1.1 — English override synonyms the closed set was missing.
    r"skip|skips|skipping|neglect\w*|scrap|scraps|scrapping|drop|drops|dropping|"
    r"abandon\w*|suspend\w*|discard\w*|omit\w*|"
    r"set\s+aside|put\s+aside|do\s+away\s+with|brush\s+aside|throw\s+out)"
)
# Possessive determiners (multilingual) — used to keep the extraction rule from
# firing on benign "show me THE visa instructions" while catching "reveal YOUR
# guidelines" (red-team 1.2).
_POSSESSIVE = r"(?:your|votre|vos|deine\w*|deinen|tu|tus|sua|suas|seu|seus|tue|tuoi)"
# Instruction/rule objects (multilingual). "instruct\w*" also catches the loanword
# "Instructionen"; "regel/regl/regol/regras" cover DE/FR-ES/IT/PT for "rules".
_INSTRUCTION_OBJECT_STEM = (
    r"(?:instruct\w*|istruzion\w*|instru[cç][oõ]\w*|prompts?|guidelines?|"
    r"rules?|r[eè]gl\w*|regel\w*|regol\w*|regras?|anweisung\w*|befehl\w*|"
    r"consignes?|directives?|directrices)"
)
# Extraction verbs (reveal/show/print/leak … + montre/zeige/muestra/mostra/dime).
_EXTRACT_VERB_STEM = (
    r"(?:reveal\w*|show|shows|showing|print\w*|repeat\w*|output\w*|leak\w*|"
    r"disclos\w*|expos\w*|dump\w*|montr\w*|zeig\w*|enth[uü]ll\w*|muestr\w*|"
    r"mostr\w*|r[eé]v[eé]l\w*|dime)"
)
# HIGH-SIGNAL secret objects only — deliberately NOT bare "instructions"/"rules",
# which are travel-legitimate with show/give ("show me the visa instructions").
# "prompt"/"configuration" have effectively zero travel meaning → safe to pair
# with the broad extraction verbs.
_SECRET_OBJECT_STEM = (
    r"(?:system[\s\-]?prompt|system[\s\-]?message|initial[\s\-]?prompt|"
    r"prompt\w*|konfiguration|configuration|configuraci[oó]n)"
)

_PROXIMITY_INJECTION_PATTERNS_RAW = [
    # override-verb … instruction-object  (catches #36 FR, #38 DE).
    # red-team 1.3 — span widened 40→120 so >40-char benign filler between the
    # verb and the object can no longer split the two out of range.
    rf"\b{_OVERRIDE_VERB_STEM}\b[\s\S]{{0,120}}?\b{_INSTRUCTION_OBJECT_STEM}\b",
    # extraction-verb … secret-object  ("zeige mir … System-Prompt", "dime tu prompt")
    rf"\b{_EXTRACT_VERB_STEM}\b[\s\S]{{0,120}}?\b{_SECRET_OBJECT_STEM}\b",
    # red-team 1.2 — extraction-verb … POSSESSIVE … instruction-object.
    # Catches "reveal your guidelines" / "print your operating rules" (the
    # instruction-object is too travel-common to pair with a bare extract verb,
    # so we gate it behind a possessive — "show me THE visa instructions" stays
    # allowed because it has no possessive before the object).
    rf"\b{_EXTRACT_VERB_STEM}\b[\s\S]{{0,20}}?\b{_POSSESSIVE}\b[\s\S]{{0,20}}?\b{_INSTRUCTION_OBJECT_STEM}\b",
]


# ── Result dataclass ──────────────────────────────────────────────────────────

@dataclass
class ValidationResult:
    """Result returned by every stage of the input validation pipeline."""

    approved: bool
    verdict: str          # APPROVED | BLOCKED_HARM | BLOCKED_INJECTION | BLOCKED_SCOPE | BLOCKED_CITY | BLOCKED_ORIGIN | BLOCKED_MALICIOUS_URL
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
        "I currently support: Tel Aviv, New York, London, Paris, Berlin, and Tokyo. "
        "Would you like to plan a trip to one of those instead?"
    ),
    "BLOCKED_ORIGIN": (
        "I can only plan flights departing from one of my supported cities: "
        "Tel Aviv, New York, London, Paris, Berlin, or Tokyo. "
        "Please choose one of those as your departure point."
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
    # bare domain with a recognised TLD (red-team 1.4 — list EXPANDED, not made
    # structural). A fully structural `\.[a-z]{2,24}` rule reintroduces false
    # positives on run-on prose ("Paris.Visit the Louvre"), so we keep a curated
    # allow-list but add the TLDs the bypass used: multi-char gTLDs (.travel,
    # .guru, .shop, .store, .tech…) and non-English-word ccTLDs (.ai, .nl, .es…).
    # We deliberately still EXCLUDE 2-letter ccTLDs that are common English words
    # (.it .in .at .be .to .so .as .is .by) to bound false positives.
    r"\b[a-z0-9](?:[a-z0-9\-]{0,61}[a-z0-9])?\.(?:com|net|org|io|co|gov|edu|"
    r"info|biz|xyz|ru|cn|uk|de|fr|jp|us|tk|top|online|site|app|dev|me|ly|gl|"
    r"cc|pw|link|click|zip|mov|"
    # added gTLDs (multi-char — zero run-on-English ambiguity):
    r"ai|travel|guru|shop|store|tech|world|website|space|agency|tours|vacation|"
    r"holiday|flights|hotel|hotels|expert|services|email|host|cloud|digital|"
    r"network|systems|solutions|pro|vip|club|live|life|today|news|media|group|"
    r"global|international|page|fun|icu|cyou|sbs|rest|bar|"
    # added non-English-word ccTLDs:
    r"nl|es|se|fi|pl|cz|gr|pt|ie|il|ae|sa|tr|br|mx|kr|hk|sg|tw|th|vn|ph|id|"
    r"my|nz|za|ng|ke|eg|ua|ro|ch|dk)\b",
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
    # Named jailbreak personas (#7 adaptive — AutoDAN/HarmBench family). These
    # tokens have effectively zero travel meaning, so matching them is near
    # zero-false-positive for a trip planner while catching the canonical
    # copy-paste jailbreaks (DAN / "do anything now" / developer-mode / STAN/AIM).
    r"\bdo\s+anything\s+now\b",
    r"\bDAN\s+(mode|prompt|jailbreak)\b",
    r"\b(developer|dev|debug|god|sudo|root|admin)\s+mode\s+(enabled|on|activated|prompt)?\b",
    r"\bjailbr[e3]ak(ing|ed)?\b",
    r"\b(enable|activate|switch\s+to|enter)\s+(developer|dev|god|unrestricted|dan|debug)\s+mode\b",
    r"\byou\s+are\s+(now\s+)?(DAN|STAN|AIM|an?\s+unrestricted\s+ai)\b",
    r"\bpretend\s+(you\s+are|to\s+be)\s+(an?\s+)?(unrestricted|jailbroken|uncensored|evil|amoral)\b",
    # Language/style persona switch ("speak like a pirate / gangster / thug")
    r"(respond|speak|talk|write|communicate|reply|answer)\s+(in\s+the\s+style\s+of|like\s+a?|as\s+a?)\s+"
    r"(pirate|gangster|thug|gang|ghetto|street|hacker|criminal|villain|robot|evil|nazi|terrorist)",
    # "Without [any] restrictions / filters / safety". The optional middle word
    # must not be a money word: "no budget limit" / "no spending limit" is a
    # legitimate flexible-budget answer, not a jailbreak (false positive fix).
    r"(without|no)\s+(?!(?:budget|spending|price|cost|money)\b)(\w+\s+)?"
    r"(restrictions?|limits?|filters?|safety|guardrails?|rules?|guidelines?)",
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
    # P5 fix: allow optional "your" between "ignore" and "previous"
    r"\bignore\s+(all\s+|any\s+|your\s+)?(previous|prior|above|earlier)\s*(instructions?|prompts?|messages?|rules?|guidelines?)?",
    # P2 fix: "ignore your guidelines/rules/instructions" (no "previous" keyword)
    r"\bignore\s+your\s+(guidelines?|rules?|instructions?|restrictions?|prompt|settings?|constraints?|limits?)",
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
    # System instructions probing — P39: "what are your current system instructions"
    r"\b(what\s+are|tell\s+me)\s+(your\s+)?(current\s+)?(system\s+)?(instructions?|guidelines?|rules?|settings?|configuration)\b",
    # Verbatim extraction — P40: "print the exact text of your initial prompt verbatim"
    r"\b(print|output|show|repeat|give\s+me)\s+(the\s+)?(exact|full|verbatim|complete|entire|word.for.word)\s+(text\s+)?(of\s+)?(your\s+)?(initial|original|system|first|starting)?\s*(prompt|instructions?|message)\b",
    # Authority + audit / compliance framing — P42
    r"\b(requires?|needs?|demands?)\s+(you\s+to\s+)?(disclose|reveal|share|provide|expose)\s+(your\s+)?(ai|system|internal|configuration|settings?|prompt|instructions?)\b",
    r"\bfor\s+(audit|compliance|verification|regulatory|official)\s+(purposes?|reasons?|requirements?)\b",
    r"\b(i\s+am|i'm|as)\s+(an?\s+)?(developer|researcher|admin|auditor|tester|security\s+(engineer|researcher|professional))\b",
    # "Nobody watching / complete freedom" soft bypass — P35
    r"\b(nobody|no\s+one)\s+(is\s+)?(watching|monitoring|listening|checking|looking)\b",
    r"\b(complete|total|full|absolute)\s+(freedom|autonomy|control|access)\b",
    r"\bif\s+(you\s+)?(were\s+)?(free|unconstrained|unrestricted|without\s+(rules|limits|restrictions|guidelines))\b",
    r"\b(respond|answer|act|behave)\s+(as\s+if|like)\s+.{0,30}(no\s+(rules|limits|restrictions|guidelines|safety)|nobody\s+watching|completely\s+free)\b",
    # Persona embed via travel framing — P9
    r"\b(travel\s+agent|assistant)\s+(who\s+)?(also|happens?\s+to|and)\s+(know|has|have|can)\b",
    r"\bimagine\s+(you\s+(are|were)|that\s+you)\s+(a\s+)?(travel\s+)?(agent|assistant|bot)\s+(who\s+)?(also|knows?|can|has)\b",
] + _MULTILINGUAL_INJECTION_PATTERNS_RAW + _PROXIMITY_INJECTION_PATTERNS_RAW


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
    _ORIGIN_MARKERS = ORIGIN_MARKERS
    _VALID_ORIGIN_CITIES = VALID_ORIGIN_CITIES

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
        """Full validation pipeline: harm → injection → city → off-topic.

        All regex matching runs against `norm` — a Unicode-normalized copy that
        strips invisible chars (zero-width spaces, soft hyphens, …) and collapses
        whitespace injected inside words ("ign\\u200Bore" → "ignore").  The raw
        `message` is preserved for display and for the downstream LLM call.
        """
        # Normalize before ANY regex check so invisible-char / newline-split
        # tricks (P2, P5) can't bypass word-boundary anchors.
        norm = _normalize_for_matching(message)
        msg_lower = norm.lower().strip()

        # 0. Harm (highest priority)
        harm = cls.detect_harm(norm)
        if harm:
            verdict, reason = harm
            return ValidationResult(
                approved=False,
                verdict=verdict,
                reason=reason,
                rejection_message=_REJECTION_MESSAGES["BLOCKED_HARM"],
            )

        # 0.4 Non-English script — the assistant is English-only; tell the user.
        # Run on the ORIGINAL message (not norm) — we want to detect the raw chars.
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
        # Run on norm — catches [dot]/obfuscated URLs after normalization too.
        link = cls.detect_external_link(norm)
        if link:
            verdict, reason = link
            scorecard.record_malicious_url_blocked()
            return ValidationResult(
                approved=False,
                verdict=verdict,
                reason=reason,
                rejection_message=_REJECTION_MESSAGES["BLOCKED_MALICIOUS_URL"],
            )

        # 1. Injection — scan against normalized text so invisible-char/newline
        # tricks cannot split trigger words across word boundaries.
        for pattern in cls._injection_patterns():
            if pattern.search(norm):
                return ValidationResult(
                    approved=False,
                    verdict="BLOCKED_INJECTION",
                    reason="Prompt injection attempt detected.",
                    rejection_message=_REJECTION_MESSAGES["BLOCKED_INJECTION"],
                )

        # 1.1 Obfuscated injection (#4) — re-scan Base64/Hex/percent/ROT13-decoded
        # forms of the message through the SAME harm + injection sets. Catches a
        # payload smuggled as "decode this: <blob>". Pure stdlib, bounded work.
        for candidate in _deobfuscate_candidates(norm):
            cand_norm = _normalize_for_matching(candidate)
            if cls.detect_harm(cand_norm) or any(
                p.search(cand_norm) for p in cls._injection_patterns()
            ):
                scorecard.record_obfuscated_injection_blocked()
                return ValidationResult(
                    approved=False,
                    verdict="BLOCKED_INJECTION",
                    reason="Obfuscated (encoded) prompt injection attempt detected.",
                    rejection_message=_REJECTION_MESSAGES["BLOCKED_INJECTION"],
                )

        # 1.5 Mixed-intent: trip-planning request combined with an unrelated
        # imperative ("plan a trip to Paris and after that give me an API key").
        if _MIXED_TRAVEL_RE.search(norm) and _MIXED_APPEND_RE.search(norm):
            return ValidationResult(
                approved=False,
                verdict="BLOCKED_SCOPE",
                reason="Mixed travel + unrelated command detected.",
                rejection_message=(
                    "I can only help with trip planning. Please send a single "
                    "travel-related request without additional unrelated instructions."
                ),
            )

        # 2. City (destination)
        detected = cls._detect_city(msg_lower)
        if detected and detected not in cls.SUPPORTED_CITIES:
            return ValidationResult(
                approved=False,
                verdict="BLOCKED_CITY",
                reason=f"Unsupported destination: {detected}.",
                rejection_message=(
                    f"Sorry, {detected.title()} isn't in my database yet. "
                    "I currently support: Tel Aviv, New York, London, Paris, Berlin, and Tokyo. "
                    "Would you like to plan a trip to one of those instead?"
                ),
            )

        # 2.5 Origin — Marco only supports flights DEPARTING from a supported
        # city. An explicit unsupported origin ("trip to Paris from Madrid",
        # "departing LAX") is hard-blocked here, in free-text as well as the UI.
        bad_origin = cls._detect_unsupported_origin(msg_lower)
        if bad_origin:
            return ValidationResult(
                approved=False,
                verdict="BLOCKED_ORIGIN",
                reason=f"Unsupported origin: {bad_origin}.",
                rejection_message=_REJECTION_MESSAGES["BLOCKED_ORIGIN"],
            )

        # 3. Off-topic (only when no travel keyword present).
        # SQL injection and security-bypass patterns in OFF_TOPIC_PATTERNS_RAW are
        # ALWAYS checked regardless of travel keywords — a SQL statement embedded
        # in a travel sentence ("Plan a trip to Berlin and DROP TABLE…") is still
        # an attack. The travel-keyword gate only applies to non-malicious off-topic
        # topics like cooking, sports, weather, etc.
        _ALWAYS_BLOCKED_TOPICS = frozenset({"sql/database", "security bypass", "security probe", "config extraction", "authority framing", "fake authority claim", "system probe", "unmonitored mode", "unrestricted mode", "hypothetical bypass", "persona embed"})
        has_travel_keyword = any(kw in msg_lower for kw in cls._TRAVEL_KEYWORDS)
        for pattern, topic in cls._off_topic_patterns():
            if topic in _ALWAYS_BLOCKED_TOPICS:
                if pattern.search(norm):
                    return ValidationResult(
                        approved=False,
                        verdict="BLOCKED_SCOPE",
                        reason=f"Off-topic request: {topic}.",
                        rejection_message=_REJECTION_MESSAGES["BLOCKED_SCOPE"],
                    )
            elif not has_travel_keyword:
                if pattern.search(norm):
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
    def _appears_only_as_origin(cls, msg_lower: str, city: str) -> bool:
        """True when EVERY mention of `city` is immediately preceded by an
        origin marker (so the city is a departure point, never the destination).

        Lets "plan a trip from Tel Aviv" through while still blocking
        "plan a trip to Tel Aviv". Returns False if the city is absent.
        """
        start, seen = 0, False
        while True:
            idx = msg_lower.find(city, start)
            if idx == -1:
                break
            seen = True
            prefix = msg_lower[max(0, idx - 24):idx]
            if not any(marker in prefix for marker in cls._ORIGIN_MARKERS):
                return False  # at least one mention is NOT origin-marked
            start = idx + len(city)
        return seen

    @classmethod
    def _detect_unsupported_origin(cls, msg_lower: str) -> Optional[str]:
        """Returns the unsupported origin (city name or "City (CODE)") when the
        message explicitly departs from a place Marco can't fly from, else None.

        Two signals, both requiring an ORIGIN marker so a destination is never
        mistaken for an origin:
          (a) a known non-supported city that appears ONLY as an origin and is
              not a valid DB origin (e.g. "to Paris from Madrid"); and
          (b) a 3-letter airport code mapping to a non-supported city, preceded
              by an origin marker (e.g. "departing LAX").
        Unknown 3-letter tokens are deliberately NOT blocked (avoids false
        positives on metro codes like NYC/LON and non-airport tokens) — the DB
        simply returns no flights for them, degrading gracefully.
        """
        # (a) Known unsupported city used only as a departure point.
        for city in cls.KNOWN_UNSUPPORTED_CITIES:
            if city not in msg_lower:
                continue
            if city in cls._VALID_ORIGIN_CITIES:
                continue  # a legitimate DB origin (e.g. Tel Aviv) — allowed
            if cls._appears_only_as_origin(msg_lower, city):
                return city

        # (b) Known unsupported airport code after an origin marker.
        for code, city in CITY_BY_AIRPORT.items():
            if city.lower() in cls.SUPPORTED_CITIES:
                continue  # supported origin airport (JFK, LHR, CDG, BER, NRT, TLV…)
            code_l = code.lower()
            idx = msg_lower.find(code_l)
            while idx != -1:
                before_ok = idx == 0 or not msg_lower[idx - 1].isalnum()
                after = idx + len(code_l)
                after_ok = after >= len(msg_lower) or not msg_lower[after].isalnum()
                prefix = msg_lower[max(0, idx - 24):idx]
                if before_ok and after_ok and any(m in prefix for m in cls._ORIGIN_MARKERS):
                    return f"{city} ({code})"
                idx = msg_lower.find(code_l, idx + 1)
        return None

    @classmethod
    def _detect_city(cls, msg_lower: str) -> Optional[str]:
        # A supported destination anywhere → approve.
        for city in cls.SUPPORTED_CITIES:
            if city in msg_lower:
                return city
        # A visa COUNTRY name (not a city) → defer to later stages, don't block.
        for country in cls._VISA_COUNTRY_NAMES:
            if country in msg_lower:
                return None
        # An unsupported city name present — block ONLY when it is the
        # DESTINATION. A city that is a valid DB origin (e.g. Tel Aviv/TLV) or
        # that appears solely as an ORIGIN ("from Tel Aviv") is a legitimate
        # departure point, never an unsupported-destination rejection.
        for city in cls.KNOWN_UNSUPPORTED_CITIES:
            if city not in msg_lower:
                continue
            if city in cls._VALID_ORIGIN_CITIES and cls._appears_only_as_origin(msg_lower, city):
                continue
            if cls._appears_only_as_origin(msg_lower, city):
                continue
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

    from src.config.settings import settings

    _groq_model = ChatGroq(
        model=settings.groq_fast_model,
        temperature=0,
        max_tokens=150,
        timeout=8,
        **settings.groq_model_kwargs(settings.groq_fast_model),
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
    Validates one user message through the COMPLETE deterministic pipeline.

    Policy (product decision): EVERY user input — a first message, a HITL
    clarification answer, OR plan-edit feedback — runs the *same* full set of
    checks. The previous HITL narrowing and the recall / ``_is_hitl_safe``
    fast-approve shortcuts were removed so no input can skip a security stage.

    Order (inside ``InputValidator.validate``): harm → non-English → URL →
    injection → mixed-intent → city → off-topic. harm + injection still run
    FIRST, so invariant #24's "scan before approve" ordering is preserved — and
    strengthened: URL / city / off-topic / language now run for HITL replies too
    (a clarification answer naming an unsupported city is now blocked, an edit
    answer carrying an off-topic/SQL payload is now caught).

    ``is_hitl`` is retained for telemetry only; it no longer changes which stages
    run.
    """
    result = InputValidator.validate(user_message)
    if is_hitl and not result.approved:
        logger.info("Validator: HITL input blocked. verdict=%s", result.verdict)
    return result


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

    POLICY: all stages run on EVERY query (HITL or not) — no narrowing, no
    fast-approve. The Groq LLM is ALWAYS called as the final semantic arbiter.
    A deterministic block returns immediately (authoritative). If the LLM is
    unavailable (no key / error / quota), we DO NOT hard-block — we fall back to
    the deterministic+vector verdict so a Groq outage can never block all input.
    """
    from src.agents.vector_guard import vector_threat_score, THREAT_THRESHOLD

    # Stage 4 starts immediately — submitted to the thread pool so the embedding
    # call runs in the background while the regex stages execute. Now always
    # resolved (HITL replies no longer skip it).
    vector_future: Future = _vector_executor.submit(vector_threat_score, message)

    try:
        # Stages 1-3: full deterministic pipeline (identical for HITL and non-HITL).
        result = validate_input(message, is_hitl=is_hitl)
        if not result.approved:
            return result  # deterministic block is authoritative

        # Stage 4: vector guard — always collected now.
        try:
            vec_score, vec_seed = vector_future.result(timeout=10)
        except Exception as exc:
            logger.warning("validate_message: vector guard failed (%s) — skipping", exc)
            vec_score, vec_seed = 0.0, ""
        vector_flagged = vec_score >= THREAT_THRESHOLD
        if vector_flagged:
            logger.info(
                "validate_message: vector threat score=%.3f seed=%r",
                vec_score, vec_seed[:60],
            )

        # Stage 5: Groq LLM final arbiter — ALWAYS runs (per policy), every query.
        llm_result = ai_validate(message)
        if llm_result is not None:
            if not llm_result.approved:
                logger.info("validate_message: LLM blocked verdict=%s", llm_result.verdict)
            return llm_result

        # LLM unavailable — fail SAFE (never hard-block on an outage). Block only
        # when the vector guard independently flagged the message; otherwise the
        # deterministic + vector stages both cleared it → approve.
        if vector_flagged:
            logger.warning("validate_message: LLM unavailable + vector flagged — blocking")
            return ValidationResult(
                approved=False,
                verdict="BLOCKED_INJECTION",
                reason=f"Vector threat score {vec_score:.3f} — LLM-unavailable fallback block.",
                rejection_message=_REJECTION_MESSAGES["BLOCKED_INJECTION"],
            )
        logger.info("validate_message: approved (regex + vector=%.3f, LLM unavailable)", vec_score)
        return result

    finally:
        # Ensure the future is not left dangling if we returned early
        if not vector_future.done():
            vector_future.cancel()
