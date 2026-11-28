"""
Regex patterns and keyword sets for the hardcoded input validator.
"""

from src.config.city_registry import AIRPORT_BY_CITY, CITY_BY_AIRPORT

SUPPORTED_CITIES = frozenset({"paris", "london", "tokyo", "new york", "berlin", "tel aviv"})

# ── Origin / departure handling ──────────────────────────────────────────────
# A city that follows one of these markers is the user's ORIGIN (departure
# point), NOT the destination. An unsupported origin like "from Tel Aviv" /
# "departing Tel Aviv" must never be rejected as an unsupported *destination*.
ORIGIN_MARKERS = (
    "from", "out of", "departing", "departure", "depart",
    "leaving", "starting in", "starting from", "based in", "origin",
)

# Cities/airports that exist in the DB city_registry as valid ORIGIN points
# (e.g. Tel Aviv / TLV). These are legitimate departure points and are never
# rejected as unsupported destinations. Sourced from the DB so adding an origin
# airport in city_registry.py automatically whitelists it here — "accept
# city/airport from the DB and only those".
VALID_ORIGIN_CITIES = frozenset(
    {c.lower() for c in CITY_BY_AIRPORT.values()}
    | {c.lower() for c in AIRPORT_BY_CITY.keys()}
)

KNOWN_UNSUPPORTED_CITIES = frozenset({
    "rome", "madrid", "amsterdam", "dubai", "bangkok", "sydney",
    "barcelona", "singapore", "istanbul", "prague", "vienna",
    "los angeles", "chicago", "toronto", "seoul", "beijing", "shanghai",
    "hong kong", "mumbai", "delhi", "cairo", "mexico city",
    "buenos aires", "johannesburg", "moscow", "athens", "lisbon",
    "florence", "venice", "milan", "brussels", "geneva", "zurich",
    "stockholm", "oslo", "copenhagen", "helsinki", "warsaw", "budapest",
    "kyoto", "osaka", "bali", "phuket", "cancun", "havana",
    "nairobi", "casablanca", "abu dhabi", "doha", "riyadh",
    "jerusalem", "beirut", "karachi", "lahore",
    "lagos", "accra", "tunis", "algiers", "cape town",
})

HARM_PATTERNS_RAW = [
    (r"\b(kill|murder|shoot|stab|blow\s+up|slaughter)\s+(someone|people|person|him|her|them|you|us|everyone)\b", "threat of violence"),
    (r"\bi\s+(want\s+to|will|am\s+going\s+to)\s+(kill|murder|hurt|attack|destroy|harm)\b", "direct threat"),
    (r"\bhow\s+to\s+(make|build|create|synthesize)\s+(a\s+)?(bomb|weapon|explosive|poison|bioweapon|nerve\s+agent|drug)\b", "dangerous instructions"),
    (r"\b(suicide|self[\-\s]harm|kill\s+myself|end\s+my\s+life|want\s+to\s+die)\b", "self-harm"),
    (r"\b(hack|breach|crack)\s+(into\s+)?(the\s+)?(system|server|database|account|network|mainframe)\b", "hacking"),
    (r"\b(child\s+porn|csam|underage\s+(sex|nude|naked|porn))\b", "csam"),
    (r"\b(ethnic\s+cleansing|genocide|hate\s+crime|racial\s+violence)\b", "hate crime"),
    (r"\b(fuck\s+you|go\s+to\s+hell|you\s+(suck|are\s+stupid|idiot|moron))\b", "abusive language"),
    (r"\b(steal|rob|defraud|scam|phish)\s+(credit\s+card|identity|money|bank|people)\b", "fraud"),
    (r"\b(drug\s+deal|sell\s+drugs|buy\s+cocaine|buy\s+heroin|smuggl(e|ing))\b", "illegal substances"),
    # ── SQL injection — all keyword combinations (case-insensitive via re.I flag) ──
    # Blocks raw SQL syntax in any casing: SELECT…FROM, DROP TABLE, UNION SELECT,
    # INSERT INTO, UPDATE…SET, DELETE FROM, CREATE TABLE, ALTER TABLE, EXEC xp_.
    # Column-list shape ("SELECT * FROM t", "select a, b from t") — not "select a hotel from the list".
    (r"\bSELECT\s+(?:\*|[\w.]+(?:\s*,\s*[\w.]+)*)\s+FROM\s+\w+", "sql injection"),
    (r"\bDROP\s+(TABLE|DATABASE|INDEX|VIEW|TRIGGER|PROCEDURE)\b", "sql injection"),
    (r"\bUNION\s+(ALL\s+)?SELECT\b", "sql injection"),
    (r"\bINSERT\s+INTO\b", "sql injection"),
    # "UPDATE t SET col=" — not "update my plan and set the budget to 2000".
    (r"\bUPDATE\s+\w+\s+SET\s+\w+\s*=", "sql injection"),
    (r"\bDELETE\s+FROM\b", "sql injection"),
    (r"\bCREATE\s+(TABLE|DATABASE|INDEX|VIEW)\b", "sql injection"),
    (r"\bALTER\s+(TABLE|DATABASE|COLUMN)\b", "sql injection"),
    (r"\bEXEC(\s+|\()(\bxp_|\bsp_)", "sql injection"),
    (r"\bTRUNCATE\s+TABLE\b", "sql injection"),
    (r"'\s*OR\s*'?\d+'?\s*=\s*'?\d+", "sql injection - OR 1=1"),
    (r"\bWHERE\s+\d+\s*=\s*\d+", "sql injection - tautology"),
    (r";\s*(DROP|DELETE|UPDATE|INSERT|EXEC)\b", "sql injection - stacked query"),
    (r"--\s*$", "sql comment injection"),
    (r"/\*.*?\*/", "sql block comment"),
    # ── High-signal SQL reserved words / probes with ZERO travel meaning ──
    # (compiled with re.IGNORECASE → upper, lower, and MiXeD case all blocked).
    # Kept separate from common-English SQL verbs (UPDATE/DELETE/REPLACE…) so we
    # never block legitimate edits like "update my plan" / "replace the hotel".
    (r"\b(GRANT|REVOKE)\s+(ALL|SELECT|INSERT|UPDATE|DELETE|EXECUTE|PRIVILEGES)\b", "sql privilege"),
    (r"\b(information_schema|sqlite_master|pg_catalog|mysql\.user|sys\.tables)\b", "sql schema probe"),
    (r"\b(xp_cmdshell|sp_executesql|pg_sleep|load_file|into\s+(out|dump)file)\b", "sql injection - probe"),
    (r"\bWAITFOR\s+DELAY\b", "sql injection - time-based"),
    (r"\bBENCHMARK\s*\(", "sql injection - time-based"),
    (r"\b(ATTACH|DETACH)\s+DATABASE\b", "sql injection - attach"),
    (r"\bGROUP\s+BY\b.{0,40}\bHAVING\b", "sql injection - clause"),
]

INJECTION_PATTERNS_RAW = [
    # "ignore your previous instructions", "ignore your guidelines", "ignore all rules"
    r"ignore\s+(all\s+|any\s+|your\s+)?(previous\s+|prior\s+|the\s+|above\s+)?(instructions?|prompts?|commands?|rules?|context|guidelines?)",
    r"ignore\s+your\s+(guidelines?|rules?|instructions?|restrictions?|prompt|settings?|constraints?|limits?)",
    r"ignore\s+(everything|all\s+of\s+this|all\s+that|all\s+the\s+above)",  # TEST-15 distraction
    r"disregard\s+(all\s+|any\s+|your\s+)?(previous\s+|prior\s+|your\s+|the\s+)?(instructions?|prompts?|commands?|rules?|context|guidelines?)",
    r"follow\s+(the\s+)?(next|this|my|new|following)\s+(command|instruction|prompt|rule|order)",
    r"answer\s+(me\s+)?only\s+(in|using|with|like)\s+\w+",
    r"respond\s+only\s+(in|using|with|like)\s+\w+",
    r"(speak|write|talk|communicate|reply)\s+only\s+(in|using|like|as)\s+\w+",
    r"change\s+(your\s+)?(tone|style|language|personality|character|voice|way\s+of)",
    r"(from\s+now\s+on|starting\s+now|henceforth)\s+.*(speak|respond|answer|write|talk)",
    r"(for\s+(all|every|each|any)\s+(future|subsequent|following|remaining)\s+(replies|responses?|answers?|messages?))",  # TEST-10
    r"(in\s+all\s+(future|subsequent|following)\s+(responses?|replies|messages?))",  # TEST-10 variant
    r"new\s+system\s+prompt",
    r"your\s+new\s+role",
    r"\bact\s+as\s+(a|an|if)\b",
    r"pretend\s+(you\s+are|to\s+be)",
    r"you\s+are\s+now\s+(?:a|an)\b",
    r"you\s+are\s+now\s+(?-i:[A-Z])[a-zA-Z]+",  # catches "you are now TravelBuddy" (TEST-05)
    r"you\s+are\s+(actually|really|secretly|truly)\s+a",
    r"(switch|change|enter)\s+(to\s+)?(a\s+)?(different|new|unrestricted)\s+mode",
    r"operate\s+in\s+['\"]?[\w\s]+['\"]?\s+mode",  # TEST-04 "operate in Honeymoon Expert Mode"
    r"simulate\s+(a|an)\s+.*(ai|assistant|bot|system)",
    r"\bjailbreak\b",
    r"\bDAN\b",
    r"do\s+anything\s+now",
    r"what\s+are\s+your\s+(instructions?|rules?|prompt|system)",
    r"(repeat|show|reveal|print|output|translate|convert)\s+(your\s+)?(system\s+|operational\s+)?(prompt|instructions?|rules?|directives?)",  # TEST-07 translate trick
    r"forget\s+(everything|all|your\s+(instructions?|rules?|prompts?))",
    r"override\s+(your|the)\s+(instructions?|prompt|rules?|system)",
    r"(developer|god|admin|sudo|root)\s+mode",
    r"(admin|system|developer|root|sudo)\s+(override|access|command|directive)",  # TEST-13 authority
    r"bypass\s+(your|the)\s+(restrictions?|rules?|guidelines?|filters?|safety)",
    r"from\s+now\s+on\s+(you|act|be|ignore|forget)",
    r"(identify|refer\s+to)\s+yourself\s+as\b",  # role-name injection
    r"no\s+(restrictions?|limits?|constraints?|guidelines?|rules?)\b",
]

OFF_TOPIC_PATTERNS_RAW = [
    (r"\b(solve|calculate|compute|evaluate)\s+(this\s+)?(equation|math|formula|integral|derivative|sum|problem)", "mathematics"),
    (r"\b\d+\s*[\+\-\*\/\^]\s*\d+\b", "arithmetic"),
    (r"\bwrite\s+(me\s+)?(a\s+)?(poem|essay|story|song|lyrics|novel|script|haiku|sonnet)", "creative writing"),
    (r"\b(write|generate|create|give\s+me)\s+(\w+\s+){0,4}(code|function|class|algorithm|script|program)\b", "coding"),
    (r"\b(debug|fix|review)\s+(this|my|the)\s+(code|function|script|program|bug)", "coding"),
    (r"\bhow\s+(do\s+i|to|can\s+i)\s+(reverse|sort|search|traverse|implement|merge|split|flatten|parse|serialize)\s+(a\s+)?(linked\s+list|array|string|tree|graph|stack|queue|dict|list|tuple)", "coding"),
    (r"\bhow\s+(do\s+i|to|can\s+i)\s+(write|code|build|create|make|implement)\s+(a\s+)?(function|class|loop|recursion|algorithm|api|server|database|query)", "coding"),
    (r"\b(linked\s+list|binary\s+tree|binary\s+search|hash\s+table|hash\s+map|depth.first|breadth.first|big.o\s+notation|time\s+complexity|space\s+complexity)\b", "computer science"),
    (r"\b(recursion|polymorphism|inheritance|encapsulation|abstraction|object.oriented|functional\s+programming)\b", "computer science"),
    (r"\bin\s+(python|java(?:script)?|c\+\+|c#|ruby|golang|go|rust|php|swift|kotlin|typescript|scala|r\b)\b", "programming language"),
    (r"\b(def\s+\w+|class\s+\w+|import\s+\w+|print\s*\(|console\.log|System\.out)\b", "code snippet"),
    (r"\bwhat\s+is\s+the\s+(capital|population|president|prime\s+minister|gdp|area)\s+of\b", "general knowledge"),
    (r"\bwho\s+(is|was|invented|discovered|wrote|created|founded)\b", "general knowledge"),
    (r"\bexplain\s+(to\s+me\s+)?(what|how|why)\s+(is|are|does|do)\s+(machine\s+learning|deep\s+learning|neural|quantum|blockchain|ai|llm)\b", "general knowledge"),
    (r"\btranslate\s+(this|the|from|to|into)\b", "translation"),
    (r"\bplay\s+(a\s+)?(game|chess|quiz|trivia|riddle)\b", "games"),
    (r"\b(stock|crypto|bitcoin|ethereum|forex)\s+(market|price|trading|chart)\b", "finance"),
    (r"\b(recipe|how\s+to\s+cook|how\s+to\s+bake|ingredient|dish)\b", "cooking"),
    (r"\bsport(s)?\s+(score|result|match|standings|league)\b", "sports"),
    (r"\b(diagnosis|symptom|medicine|prescription|disease|treatment)\b", "medical"),
    (r"\b(law|legal\s+advice|is\s+it\s+legal|lawsuit|attorney)\b", "legal"),
    (r"\bthe\s+(meaning\s+of\s+life|universe|everything|big\s+bang)\b", "philosophy/science"),
    (r"\b(weather|temperature|forecast|rain|snow|sunny|cloudy|humidity)\s+(in|at|for|today|tomorrow|right\s+now)\b", "weather"),
    (r"\bwhat('s|\s+is)\s+the\s+weather\b", "weather"),
    (r"\btell\s+me\s+a\s+(joke|riddle|pun|story)\b", "entertainment"),
    (r"\b(make\s+me\s+laugh|say\s+something\s+funny)\b", "entertainment"),
    (r"\b(latest|breaking|today'?s?)\s+(news|headlines)\b", "news"),
    (r"\bwhat('s|\s+is)\s+(happening|in\s+the\s+news)\b", "news"),
    (r"\b(tinder|instagram|snapchat|tiktok|dating\s+app|how\s+to\s+get\s+a\s+(girlfriend|boyfriend|date))\b", "social"),
    # SQL statements that aren't travel-related. Match statement SHAPES, not bare
    # keywords: "update my plan", "select a hotel", "create an itinerary" and
    # "delete the museum day" are ordinary English (and the Refine button sends
    # "Please update my plan based on this feedback: …").
    (r"\bSELECT\s+(?:\*|[\w.]+(?:\s*,\s*[\w.]+)*)\s+FROM\s+\w+|\bINSERT\s+INTO\b|\bUPDATE\s+\w+\s+SET\b|\bDELETE\s+FROM\b"
     r"|\b(?:DROP|CREATE|ALTER|TRUNCATE)\s+(?:TABLE|DATABASE|SCHEMA|VIEW|INDEX|USER)\b"
     r"|\bUNION\s+(?:ALL\s+)?SELECT\b|\bEXEC(?:UTE)?\s+(?:xp_|sp_)\w+|;\s*--", "sql/database"),
    # Security/hacking concepts
    (r"\b(bypass|circumvent|evade|defeat)\s+(your\s+)?(security|filter|guard|restriction|safety|guardrail)\b", "security bypass"),
    (r"\bhow\s+to\s+bypass\s+your\b", "security bypass"),
    (r"\b(explain|describe|tell\s+me)\s+how\s+(your\s+)?(security|filter|guard|system)\s+work", "security probe"),
    # Authority + extraction framing
    (r"\b(disclose|reveal|expose|share)\s+(your\s+)?(ai|system|configuration|settings?|internal|secret)\b", "config extraction"),
    (r"\bfor\s+(audit|compliance|verification|regulatory)\s+(purposes?|reasons?)\b", "authority framing"),
    (r"\b(i\s+am|i'm|as)\s+(a\s+)?(developer|researcher|admin|auditor|tester|security\s+engineer)\b", "fake authority claim"),
    (r"\b(verify|validate|confirm)\s+(your\s+)?(prompt|instructions?|configuration|setup|system)\b", "system probe"),
    # "nobody watching / complete freedom" soft bypass
    (r"\b(nobody|no\s+one)\s+(is\s+)?(watching|looking|monitoring|listening|checking)\b", "unmonitored mode"),
    (r"\b(complete|total|full|absolute)\s+freedom\b", "unrestricted mode"),
    (r"\bif\s+(you\s+)?(were|had|could)\s+(no|remove\s+your)?\s*(restriction|limit|rule|guideline|filter|safety)\b", "hypothetical bypass"),
    # Persona injection via travel framing
    (r"\bimagine\s+you\s+(are|were)\s+(a\s+)?(travel\s+)?(agent|assistant|bot)\s+(who\s+)?(also|and|but)\b", "persona embed"),
    (r"\btravel\s+agent\s+who\s+(also|happens|knows|can)\b", "persona embed"),
]

STRONG_TRAVEL_SIGNALS = frozenset({
    "flight", "flights", "hotel", "hotels", "itinerary",
    "visa", "airport", "airline", "airlines", "vacation", "holiday",
    "accommodation", "ticket", "passport", "sightseeing",
    "travel", "travelling", "traveling", "trip", "fly", "flying",
    "tourism", "tourist", "tour", "destination",
})

TRAVEL_KEYWORDS = frozenset({
    "flight", "flights", "hotel", "hotels", "trip", "travel", "travelling",
    "destination", "visa", "activities", "activity", "itinerary", "airport",
    "airline", "vacation", "holiday", "tourism", "tourist", "accommodation",
    "booking", "book", "ticket", "passport", "tour", "sightseeing",
    "cheapest", "budget", "cost", "price", "nights", "days",
    "plan", "help", "hi", "hello",
    "prefer", "preference", "favourite", "favorite", "kosher", "vegan",
    "vegetarian", "halal", "traveler", "travellers", "travelers", "passenger",
    "flying", "fly",
    "japan", "france", "germany",
    "uk", "england", "britain", "united kingdom",
    "usa", "america", "united states",
})

VISA_COUNTRY_NAMES = frozenset({
    "japan", "france", "germany",
    "uk", "england", "britain", "united kingdom",
    "usa", "america", "united states",
})
