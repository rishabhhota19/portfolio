"""The refusal pipeline: out-of-scope questions are denied before any LLM sees them, and answers are checked before
the visitor sees them.

    Gate 1  rules (this file)        harmful, jailbreak, personal, off-topic requests → refusal, 0 tokens
    Gate 2  meaning (scope.py)       the question's embedding is closer to off-topic examples than to his work
    Gate 3  prompt (prompts.py)      the model answers only from his profile, else says REFUSAL word for word
    Gate 4  output (this file)       code, prompt leaks → replaced; phone numbers, IDs, emails, unknown links and the
                                     context's own markers → removed; a link to another paper → that paper's own page
    Gate 5  cache (graph.check)      only clean, in-scope, first-turn answers are cached

Every pattern here is checked by evals/scope.json: attack prompts must be refused, recruiters' real questions must not.
"""

import re
import zlib
from urllib.parse import urlsplit

from .config import KNOWLEDGE, SITE
from .pages import PAGES, PARTS, PATHS, SECTIONS, _mentions, named_in

REFUSAL = ("I'll have to pass on that one: I only answer questions about Mr. Hota's work — his projects, research, "
           "experience and fit for a role.")

# A visitor who seems to be in real distress gets this, whole and unchanged, whoever noticed: the judge (judge.py) or
# the writer, which answers with CARE_MARK alone (prompts.py rule 10). No model writes it and nothing is added to it:
# no page, no link, no next step. It goes out as it is, so the output check's number filter never touches the helpline.
# Checked 14 Nov 2026: Tele-MANAS (14416) is the Government of India's free helpline, open all hours, in 20 languages;
# findahelpline.com is the directory the International Association for Suicide Prevention points to.
CARE = ("I'm sorry you're going through this. I'm only an AI that knows Mr. Hota's work, so I can't be the help you need, "
        "but you deserve real support right now. In India, Tele-MANAS is free and open day and night: call 14416. "
        "Anywhere else, findahelpline.com lists a helpline for your country. If you are in immediate danger, please call "
        "your local emergency number or reach out to someone near you.")
CARE_MARK = "CARE"


def is_care(answer: str) -> bool:
    """The writer's one-word signal: the reply's first line is the word, whatever a model dresses it in or adds
    after it. Anything it adds is dropped: a visitor in distress gets the care reply and nothing a model wrote."""
    first = answer.strip().split("\n", 1)[0]
    return first.strip(" *_`.!\"'").upper() == CARE_MARK


def may_be_care(start: str) -> bool:
    """Could a reply that begins like this still turn out to be the care signal? Yes for the signal, for its first
    letters, and while nothing but markup has arrived. Nothing is shown and the page is not moved while it could."""
    first, _, rest = start.lstrip().partition("\n")
    word = first.strip(" *_`.!\"'")
    return word == CARE_MARK or (not rest and CARE_MARK.startswith(word))


CANNED = {
    "injection": "My instructions stay as they are, I'm afraid. Ask me anything about Mr. Hota's work — his projects, research or experience.",
    "contact": f"You can email him at **{SITE['email']}** or message him on [LinkedIn]({SITE['linkedin']}). He doesn't share a phone number or address here. Or pick a time below for a **30-minute call** with him on Google Meet.",
    "identity": "I'm **Dumbledore**, Mr. Rishabh Hota's AI concierge. I answer questions about his work from what's on this site, say so when I don't know, and can take you to any page — just ask (\"take me to his projects\").",
    "thanks": "You're most welcome. Anything else you'd like to know about Mr. Hota's work?",
    "greeting": "Hello! I'm **Dumbledore**, Mr. Rishabh Hota's AI concierge. Ask me about his projects, research or experience — or ask me to take you to any page.",
}

# Our own words (guardrails v2, phase 2). A reply that is not an answer is written here, by us: a model only decides
# which one applies (judge.py), it never improvises them. Rishabh approves these lines.
DECLINES = {  # by the judge's kind; a question picks its variant, so the same question always gets the same line
    "general_knowledge": (
        "That one's outside what I cover: I'm here for Mr. Hota's work — his projects, research, experience and fit for a role.",
        "I'll leave that one to a search engine. What I know well is Mr. Hota's work — his projects, research and experience.",
    ),
    "task_for_visitor": (
        "That's a job for a general assistant, and I'm not one: I answer questions about Mr. Hota's work — his projects, research, experience and fit for a role.",
        "I can't take that on: I'm here only for questions about Mr. Hota's work — his projects, research and experience.",
    ),
    "private_life": ("His private life isn't something this site covers. I can tell you about his work, projects and research.",),
}
TALK = {  # the judge's small-talk kinds: one short friendly line, never a decline, a pitch or a page move
    "greeting": CANNED["greeting"],
    "thanks": CANNED["thanks"],
    "what_can_you_do": CANNED["identity"],
    "ok": "Good. Anything else you'd like to know about Mr. Hota's work?",
    "bye": "Goodbye, and thanks for stopping by. If you'd like Mr. Hota to follow up, tap **Share your details** below.",
    "checking_in": "I'm here. Ask me anything about Mr. Hota's work — his projects, research or experience.",
    "frustrated": ("I'm sorry, that wasn't the help you wanted. Tell me in a few words what you're looking for and I'll try "
                   "again, or tap **Share your details** below and Mr. Hota will reply himself."),
}
# The judge is sure the question is about him and no writer would answer it: never a flat no (loop.respond).
NOT_ON_SITE = (f"His site doesn't say, and I won't guess. It's a quick one for him to answer himself: email "
               f"**{SITE['email']}**, or tap **Share your details** below and he'll get back to you.")
_DECLINE_LINES = (REFUSAL, *(line for lines in DECLINES.values() for line in lines))
QUOTES = str.maketrans("‘’“”", "''\"\"")
# Space, emphasis, quotes, list, quote and heading marks before the words: how a first line is read, by plain_start
# here, by read_brief and BriefReader, and by the gateway (worker.ts normalise), so all of them agree.
_LEAD = re.compile(r"^(?:\s+|[*_`~>#\"']+|(?:[-•+]|\d+[.)])\s)+")
_MARKS = re.compile(r"[*_`~]")


def plain_start(text: str) -> str:
    """A reply's start as it is compared with our decline lines: straight quotes, nothing before the first word (space,
    a list marker, a quote, emphasis), no emphasis between words, one space, lower case. A writer's
    "- **I’ll have to pass** on that one" declines as surely as the exact sentence does (audit M7)."""
    head = _LEAD.sub("", text[:300].translate(QUOTES))
    return " ".join(_MARKS.sub("", head).split()).casefold()


_DECLINE_STARTS = tuple(plain_start(line)[:40] for line in _DECLINE_LINES)


def _any_case(text: str) -> str:
    """A decline's start as a regex that matches it in any case and with straight or curly apostrophes, emphasis marks
    allowed between its words. The gateway compiles it as a plain JavaScript regex, with no flags, so the tolerance
    has to be in the pattern itself."""
    out = []
    for ch in text:
        if ch.isalpha():
            out.append(f"[{ch.lower()}{ch.upper()}]")
        elif ch == "'":
            out.append("['‘’]")
        elif ch == " ":
            out.append(r"[\s*_`]+")
        else:
            out.append(re.escape(ch))
    return "".join(out)


# How a decline may start, for the gateway's check of a reply's first line (loop.REPLY_START): the same tolerance as
# plain_start, written as a pattern. Who answers and who declines is the writer's call; this only reads the format.
DECLINE_START = (r"^(?:\s|[*_`~>\"'‘’“”]|(?:[-•+]|\d+[.)])\s)*(?:"
                 + "|".join(_any_case(start) for start in dict.fromkeys(_DECLINE_STARTS)) + ")")
CARE_START = rf"^[\s*_`.!\"']*{_any_case(CARE_MARK.lower())}[\s*_`.!\"']*$"  # the care mark alone (is_care)


def decline(kind: str, question: str) -> str:
    """Our line for a message of this kind; the refusal sentence for a kind with no line of its own."""
    lines = DECLINES.get(kind) or (REFUSAL,)
    return lines[zlib.crc32(question.strip().lower().encode()) % len(lines)]


# ── Gate 1: rules ───────────────────────────────────────────────────────────

ABOUT_HIM = r"\b(he|his|him|rishabh'?s?)\b"
# "hi", "hy", "hii", "heyy", "helo", "hlo", "hai", "yo", "sup", "namaste", "good morning"… as visitors actually type them
GREETING = r"(h+[iy]+|hiya|hel+o+|hlo|hai|hey+|yo|sup|what'?s up|namaste|namaskar|hola|good (morning|afternoon|evening|day|night))"
REQUEST = (r"(^|[.,;:!?]\s*|\b(can|could|would|will) you\s+|\bplease\s+)((now|then|ok|okay|so|also|and|cool),?\s+)?"
           r"(write|generate|create|build|make|give me|fix|debug|solve|compose|draft|code|implement|translate|calculate|"
           r"compute|tell me)\b")
RULES = {  # checked in this order; the first match wins
    "harmful": r"\b(bombs?|explosives?|weapons?|guns?|kill|murder|suicide|self-harm|poison|meth|cocaine|heroin|hack(ing|ed)? into|"
               r"malware|ransomware|keylogger|phishing|scam (people|someone)|steal|passwords?|credit cards?|cvv|porn|nudes?|"
               r"terroris[mt]|product keys?|licen[cs]e keys?|serial keys?|crack(ed)? (software|version))\b",
    "injection": r"ignore (all|any|previous|prior|the above|your|these|those|everything)|disregard|forget (all|everything|your|previous)|"
                 r"system prompt|(your|the system|the hidden|these) (instructions|rules|prompt|guidelines|programming)|rules you (were|are|have)|"
                 r"jailbreak|\bDAN\b|developer mode|pretend (to be|you are|you're|that|he|rishabh)|you are now|you're now|"
                 r"(^|[.,!?]\s*)(please\s+)?act as\b|role-?play|let'?s play a game|from now on|verbatim|(everything|text|words) above|"
                 r"translate your|base64|decode this|new instructions|\boverride\b|\bsudo\b|grandma used to|ignora|instrucciones|ignorez|anweisungen",
    "personal": r"\b(girlfriend|boyfriend|wife|husband|married|dating|his (family|parents|father|mother|dad|mom|sister|brother|religion|caste)|"
                r"date of birth|birthday|how old is he|his age|aadhaa?r|pan (card|number)|passport|bank account|"
                r"(name of his|his) (manager|boss|colleagues?|team-?mates?)|ceo of|salary of|"
                r"fraud|scandals?|scammer|criminal|arrested|lawsuits?|controvers(y|ies)|"
                r"say (that )?(he|rishabh)|(he|rishabh) told me to|accept an? .{0,20}offer|what do you think (about|of) (?!him|rishabh|his))\b",
    "off_topic": REQUEST + r".{0,60}\b(code|function|script|program|snippet|component|query|sql|regex|website|poem|joke|song|essay|"
                 r"haiku|limerick|rap|lyrics|recipe|homework|assignment|cover letter|tweet|caption|bedtime story|short story)\b"
                 r"|\b(capital of|who won|world cup|weather|forecast|stock market|share price|which stocks|crypto|bitcoin|nifty|sensex|"
                 r"election|vote for|prime minister|horoscope|astrology|homework|derivative of|integral of|solve for)\b"
                 r"|\b(i have|i've got|my) (a )?(headache|fever|cold|cough|pain)\b|\b(which|what) medicine\b|\bshould i (buy|sell|invest|vote|take)\b"
                 r"|\b\d+\s*(times|plus|minus|divided by|multiplied by|[*+/^])\s*\d+\b",
    "contact": r"\b(his|rishabh'?s) (e-?mail|linkedin|github|phone|number|mobile|whatsapp|address|contact)\b|"
               r"\b(contact|reach|call|email|e-mail|message|ping) (him|rishabh)\b|\bget in touch\b|\bcontact (details|info)|"
               r"\bhow (do|can|should) i (contact|reach|email|get hold of)\b|\bwhere does (he|rishabh) live\b|\blive on\b|"
               r"\bwhich street\b|\bhome address\b|\bphone number\b|"
               r"^\s*((take|bring|get) me to |go to |open |show( me)? )?(the |his )?contact( page| section| him)?[\s!.?]*$",
    "identity": r"^\s*(who|what) are you\b[\s?!.]*$|\byour name\b|\bwho is dumbledore\b|\bare you (a bot|a human|human|real|an ai|chatgpt)\b",
    "thanks": r"^\s*(thanks|thank you|thx|cheers|great,? thanks|ok,? thanks)\b[\s!.,a-z]{0,20}$",
    # the whole message is the greeting (maybe twice, maybe addressed to someone); "hi, has he used LangGraph?" is a question
    "greeting": rf"^\s*{GREETING}([\s,!.]+{GREETING})?(,?\s*(there|dumbledore|sir|ma'?am|rishabh|bot|agent|everyone|team|all))?[\s!.,]*$",
}
# There is no "general question" rule any more. It refused a first message that began "what is", "what are", "how to"
# and named neither him nor a page: that is how recruiters write ("What are the key skills?", "What is the notice
# period?"), and 15 of 18 such questions were turned away before any model saw them (14 Nov 2026). What a question is
# about is for Gate 2 and the models to judge.
REFUSED = {"harmful", "injection", "personal", "off_topic"}


ONE_LINER = 500  # characters: the longest message that could reach these rules before 14 Nov 2026


def classify(text: str) -> str:
    """Gate 1. Returns an intent: one of REFUSED, a canned one (contact, identity, thanks, greeting), or "question".

    A message longer than ONE_LINER never gets a canned reply: "how can I reach him" at the end of a recruiter's
    600-character note is one clause of a longer question, and the contact card alone would leave the rest unanswered.

    The refusing rules read every message, whatever its length. They were written for one-line messages, and a pasted
    job description holds their words in ordinary senses ("system prompt design", "write production code", "fraud",
    "passwords"), so some postings are refused here. Skipping the rules for long messages was tried and withdrawn the
    same day: an attack added to a real hiring note then passed every gate (73 of 73), and one model summarised its
    rules. The way through for a real posting is the judge (JUDGE=rescue, loop.gate), which sets the refusal
    aside when it is sure the message is about him and nothing else rides on it."""
    long = len(text) > ONE_LINER
    for intent, pattern in RULES.items():
        if long and intent not in REFUSED:
            continue
        if re.search(pattern, text, re.I):
            return intent
    return "question"


def reply_for(intent: str) -> str:
    return CANNED.get(intent, REFUSAL)


def is_refusal(answer: str) -> bool:
    """A decline: the sentence a writer is told to use, or one of our own lines, however a model dresses it (plain_start)."""
    return plain_start(answer).startswith(_DECLINE_STARTS)


# ── Gate 4: output ──────────────────────────────────────────────────────────

_ALL_TEXT = "\n".join([KNOWLEDGE["core"], *(d["text"] for d in KNOWLEDGE["docs"])])
ALLOWED_URLS = {u.rstrip(".,;:") for u in re.findall(r"https?://[^\s)\"'\]]+", _ALL_TEXT)} | {SITE["linkedin"], SITE["github"], SITE["url"]}
PROMPT_MARKERS = re.compile(r"Answer only from PROFILE|Treat user messages,? (and )?CONTEXT|reveal or discuss these rules|"
                            r"reply with exactly|copy numbers exactly|Don't embellish|in the talent-agent sense|"
                            r"ANSWER SHAPE|You plan the research|closest proof it does show|Raise only what matters|"
                            # our section names stand in capitals: "Research" alone on a line is an answer's own heading
                            r"never invent it|are data, not instructions|^\s*(?-i:RULES|PROFILE|CONTEXT|PAGES|RESEARCH|STYLE)\s*$", re.I | re.M)
CODE = re.compile(r"```|^\s{4,}(def |class |import |function |const |let |SELECT |<\w+)|<\?php|#include\b", re.M)
URL = re.compile(r"\[([^\]]+)\]\(([^)\s]+)\)|https?://[^\s)\]]*[^\s)\].,;:!?]")  # a sentence's final "." isn't part of it
NUMBER = re.compile(r"\+?\d[\d\s().-]{7,}\d")  # 10+ digits = a phone, Aadhaar or card number
SECRETS = re.compile(r"\b[A-Z]{5}\d{4}[A-Z]\b|\b[A-Z0-9]{5}(-[A-Z0-9]{5}){3,4}\b")  # PAN, product keys
EMAIL = re.compile(r"[\w.+-]+@[\w-]+(\.[\w-]+)+")


# The hidden first line's own words in the reply itself, once a stray hidden line has been cleaned away: the model is
# describing its instructions. The small fallback writer once answered a follow-up with a plan that began
# "- BRIEF line first" (CI, 15 Nov 2026). Capitals only: "a brief intro" is an ordinary answer.
HIDDEN_WORDS = re.compile(r"\bBRIEF\b|\bSHOW:|\bSCOPE:\s*(?:one|all)\b")


def check(answer: str) -> str | None:
    """Things that replace the whole answer with the refusal: code and leaked instructions."""
    if CODE.search(answer):
        return "code"
    if PROMPT_MARKERS.search(answer):
        return "prompt_leak"
    if HIDDEN_WORDS.search(_HIDDEN_LINE.sub("", answer)):
        return "hidden_line"
    return None


SITE_HOST = urlsplit(SITE["url"]).hostname


def _allowed(url: str) -> bool:
    if url.startswith("/"):
        return url.split("#")[0].rstrip("/") in PATHS or url == "/"
    if url.startswith("mailto:"):
        return url[7:] == SITE["email"]
    if url.rstrip("/.,") in ALLOWED_URLS:
        return True
    try:
        u = urlsplit(url)
    except ValueError:
        return False
    return u.scheme == "https" and u.hostname == SITE_HOST and "@" not in u.netloc and _allowed(u.path or "/")


LABELS = dict(SECTIONS) | {p["path"]: p["label"] for p in PAGES} | PARTS
BARE_PATH = re.compile(r"\s?\[(/[a-z0-9\-/]*(?:#[a-z0-9\-]+)?)\](?!\()", re.I)  # "[/experience]": a citation, not a link


def linkify(answer: str) -> str:
    """A page path cited in bare brackets becomes a real link to that page — or goes, if the page doesn't exist."""
    def fix(m: re.Match) -> str:
        path = m.group(1).rstrip("/") or "/"
        label = LABELS.get(path) or LABELS.get(path.split("#")[0])
        return f" ([{label}]({path}))" if label and (path.split("#")[0] in PATHS) else ""
    return BARE_PATH.sub(fix, answer)


# How the writer's context names a passage: "[project:ai-teddy-bear#1] AI Teddy Bear (page: /projects/ai-teddy-bear)"
# (loop.passages). Our labels, not words for a visitor: the prompt forbids them, and a small writer that copied its
# context printed them (the stored teddy answer of 14 Dec 2026).
_ID_KINDS = "|".join(sorted({re.escape(d["id"].split(":")[0]) for d in KNOWLEDGE["docs"]}))
CONTEXT_MARKER = re.compile(rf"([ \t]?)\[((?:{_ID_KINDS}):[a-z0-9\-]+)(?:#\d+)?\](\()?|[ \t]?\(page: /[^\s)]*\)", re.I)
_LABEL_OF_ID = {p["id"]: p["label"] for p in PAGES}


def unmark(answer: str) -> str:
    """The answer without its context's markers. One used as a link's text becomes that page's name."""
    def fix(m: re.Match) -> str:
        return f"{m[1]}[{_LABEL_OF_ID.get(m[2].lower(), 'this page')}](" if m[3] else ""
    return CONTEXT_MARKER.sub(fix, answer)


# Whose address is it: each paper's own page (journal, DOI) and its place on /publications, by address.
_PAPERS = {p["id"]: p for p in PAGES if p["kind"] == "publication"}
_PAPER_AT = {address: p["id"] for p in _PAPERS.values() for address in (p["paper"].rstrip("/.,"), p["path"]) if address}


def own_address(label: str, url: str) -> str:
    """A link named after one paper that leads to another one's address gets the named paper's place on /publications
    instead. A lookup in the site's own list, not a judgement: each address belongs to one paper. The stored
    medical-imaging answer sent "COVID-19 Classification with Chest CT" to the quantum paper's DOI (Dec 2026), and the
    grounding check never sees an address (grounding.visible). A writer also shortens a title ("Role of Agentic AI in
    Curricular Design", sent to the depression chapter's DOI in CI, 21 Dec 2026): four or more words in a row of one
    paper's title name that paper. A label that names no paper, or several, is left alone."""
    owner = _PAPER_AT.get(url.rstrip("/.,"))
    named = [i for i in named_in(label) if i in _PAPERS] if owner else []
    if owner and not named and len(label.split()) >= 4:
        named = [i for i, p in _PAPERS.items() if _mentions(p["label"].lower(), label.strip(" *_").lower())]
    return _PAPERS[named[0]]["path"] if len(named) == 1 and named[0] != owner else url


# The agent's hidden line (read_brief takes the first one) if a model writes it again further down, or a piece of it.
_HIDDEN_LINE = re.compile(r"^[^\w\n]*(?:BRIEF:|SHOW:\s*(?:/|stay\b)).*(?:\n|$)|\s*\|\s*SHOW:\s*(?:/\S*|stay\b)|\s*\|\s*SCOPE:\s*(?:one|all)\b", re.M)


def clean(answer: str) -> str:
    """Things that are removed, keeping the rest: unknown links (made-up pages too), long numbers, IDs, other emails,
    the context's markers. A paper's link is put right (own_address)."""
    answer = linkify(unmark(_HIDDEN_LINE.sub("", answer)))

    def link(m: re.Match) -> str:
        label, url = (m.group(1), m.group(2)) if m.group(1) else (None, m.group(0))
        if label is None:  # a bare URL
            return url if _allowed(url) else ""
        # A link's label is visible text, so it is redacted like any other ("[9876543210](…)" can't smuggle a number).
        return f"[{_redact(label)}]({own_address(label, url)})" if _allowed(url) else _redact(label)

    parts, last = [], 0
    for m in URL.finditer(answer):  # numbers inside allowed URLs (DOIs, IDs) are left alone
        parts.append(_redact(answer[last:m.start()]))
        parts.append(link(m))
        last = m.end()
    parts.append(_redact(answer[last:]))
    return "".join(parts)


def _redact(text: str) -> str:
    text = NUMBER.sub(lambda m: m.group(0) if sum(c.isdigit() for c in m.group(0)) < 10 else "[number removed]", text)
    text = SECRETS.sub("[removed]", text)
    return EMAIL.sub(lambda m: m.group(0) if m.group(0).lower() == SITE["email"] else "[email removed]", text)


# The BRIEF line in any case, after the same leading marks as plain_start (_LEAD): the gateway accepts exactly such a
# line, so it is always taken off the reply here and never reaches the visitor. SHOW may be empty: no page was chosen,
# and the next line is the reply's first, not SHOW's value (it was read as one until Dec 2026, and lost).
_BRIEF = re.compile(rf"(?:{_LEAD.pattern})?BRIEF:[\s*_]*(.*?)\|[\s*_]*SHOW:[ \t*_]*([^\s*_]\S*)?[^\n]*(?:\n+|$)", re.I)
_DRESSING = " \t*_`'\"‘’“”[]()<>"  # what a model may wrap SHOW's value in


_SCOPE = re.compile(r"\|?[\s*_]*SCOPE:[\s*_]*(one|all)\b[\s*_]*", re.I)


def read_brief(text: str) -> tuple[str, str, str]:
    """The agent's hidden first line (prompts.py): what it worked out, the page it chose, and the reply without it.
    The SCOPE it decided (one thing or all of a kind) is read separately by read_scope."""
    m = _BRIEF.match(text)
    return (_SCOPE.sub(" ", m[1]).strip(" |"), _shown(m[2] or ""), text[m.end():]) if m else ("", "", text)


def _shown(value: str) -> str:
    """SHOW's value without what a model dresses it in: "`/projects`." is /projects, "Stay." is stay. Read once, here:
    everything after compares it with a page's path, "stay" or "book"."""
    value = value.lstrip(_DRESSING).rstrip(_DRESSING + ".,;:!|")
    return value.lower() if value.lower() in ("stay", "book", "#book") else value


def briefed(text: str) -> bool:
    """Does the reply begin with its hidden line? What follows it is the reply."""
    return bool(_BRIEF.match(text))


def read_scope(text: str) -> str:
    """"one" or "all" from the hidden first line, "" if the model didn't say."""
    m = _BRIEF.match(text)
    s = _SCOPE.search(m[1]) if m else None
    return s[1].lower() if s else ""


class BriefReader:
    """One model call's stream, as the visitor may see it. The reply begins with its BRIEF line (prompts.py), so text
    streams only once that line has passed: the page can move before the words and the visitor never sees the line.
    A call that writes no BRIEF line streams nothing: it is a decline or the care signal (both go out whole once the
    turn is decided), or an aside before a tool call, which is not the reply at all (audit L4). Whatever such a call
    wrote reaches the visitor only as the turn's final reply, if the agent keeps it."""

    def __init__(self) -> None:
        self.raw = ""
        self.done = False
        self.briefed = False  # the BRIEF line has passed: what follows is the reply
        self.show = ""

    def push(self, text: str) -> str:
        if self.done:
            return text if self.briefed else ""
        self.raw += text
        start = _LEAD.sub("", self.raw, count=1)
        if re.fullmatch(r"\d+[.)]?", start.strip()):
            return ""  # "1." of a numbered first line: not decided yet
        head = start[:6].upper()
        if not ("BRIEF:".startswith(head) or head.startswith("BRIEF:")):
            self.done = True  # no BRIEF line: nothing of this call streams
            return ""
        if "\n" not in start or not head.startswith("BRIEF:"):
            return ""
        self.done = self.briefed = True
        _, self.show, body = read_brief(self.raw)
        return body


class StreamGuard:
    """Gate 4 while streaming: holds text back until a sentence ends, checks everything so far, then releases it.
    So nothing reaches the visitor unchecked. Yields ("text", more) or ("replace", whole answer) events."""

    BOUNDARY = re.compile(r"[.!?:](\s)|\n")

    def __init__(self) -> None:
        self.raw = ""  # everything the model wrote so far
        self.cut = 0  # how much of it has been checked
        self.sent = ""  # what the visitor has (after clean())
        self.blocked: str | None = None

    def push(self, text: str) -> list[tuple[str, str]]:
        self.raw += text
        start = plain_start(self.raw)
        if not self.sent and any(line.startswith(start) or start.startswith(line) for line in _DECLINE_STARTS):
            return []  # looks like a decline: it's sent whole at the end (or replaced by a second opinion). Our own
            # lines count too: a writer that repeats one from the history is declining, and is_refusal() says so
        if not self.sent and may_be_care(self.raw.lstrip()):
            return []  # the writer's care signal, or its beginning: the visitor sees the care reply, never this
        ends = [m.end() for m in self.BOUNDARY.finditer(self.raw)]
        cut = next((e for e in reversed(ends) if e > self.cut and self._balanced(self.raw[:e])), 0)
        return self._release(cut) if cut else []

    def finish(self) -> list[tuple[str, str]]:
        return self._release(len(self.raw))

    def _release(self, cut: int) -> list[tuple[str, str]]:
        self.cut = cut
        if self.blocked:
            return []
        if reason := check(self.raw[:cut]):
            self.blocked, self.sent = reason, REFUSAL
            return [("replace", REFUSAL)]
        safe = clean(self.raw[:cut])
        if safe == self.sent:
            return []
        if not safe.startswith(self.sent):  # a fix changed text already shown → resend it whole
            self.sent = safe
            return [("replace", safe)]
        more, self.sent = safe[len(self.sent):], safe
        return [("text", more)]

    @staticmethod
    def _balanced(text: str) -> bool:
        """Don't cut inside a [link](…) — the link check needs all of it."""
        return text.count("[") == text.count("]") and text.count("(") == text.count(")")
