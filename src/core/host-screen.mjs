// What the relay can tell about a host from its own pane, before it types into it.
//
// A pane is not always ready for a prompt. A host can put a modal choice over its input box —
// Codex does it when a session nears its usage limit, offering to switch to another model —
// and a prompt typed into that choice is swallowed: the text goes nowhere and the Enter that
// should submit it answers the dialog instead, picking its first option. The round is then
// either lost or, worse, run on a model the repository's bindings did not choose. So the relay
// reads the pane first and refuses to type when it finds a dialog open, an input box that
// already holds unsent text, or a status line naming a model other than the round's binding.
//
// Everything here is a pure function of the screen text, so it stays out of the multiplexer
// adapter: the adapter reads the pane, this file says what the reading means. Detection is
// per host kind, keyed exactly as the host table's `kind` is, because the shapes are the
// hosts' own; `GENERIC` is what a kind with no entry of its own gets.
//
// Two rules hold for every reader here. A shape that is not recognised answers "nothing
// found", never "all clear by default" for the dialog check and never a mismatch for the model
// check, so an unknown host screen can only cost a missed dialog, never a stopped run on a
// pane that was fine. And nothing read off a screen is reported raw: a host draws account
// details in the same lines as its warnings, so every quoted string goes through `redact`.

// How much of a pane the relay reads for these checks, and how much of that reading counts as
// "drawn over the input box right now". A dialog is at the bottom of the screen; a numbered
// list further up is transcript, which is one of the few things that can be mistaken for one.
export const SCREEN_LINES = 80;
export const WINDOW_LINES = 16;

// Account identifiers are drawn in the same lines as a host's warnings — a plan or limit
// notice can name the signed-in account — and the relay must neither keep nor print them.
// Anything shaped like an address, a handle, or an opaque identifier is replaced before the
// line is quoted, and the result is capped: a stop line is for reading, not for a screen dump.
const REDACTIONS = [
  [/[\w.+-]+@[\w-]+\.[\w.-]+/g, "<redacted>"], // addresses
  [/\b(?:org|acct|account|user|sess|sk|pk|key|token|cus|sub)[-_][A-Za-z0-9_-]{4,}/gi, "<redacted>"], // prefixed identifiers
  [/\b[0-9a-f]{16,}\b/gi, "<redacted>"], // digests and raw keys
  [/(^|\s)@[A-Za-z0-9][\w.-]{2,}/g, "$1<redacted>"], // handles
];
export const MAX_QUOTE = 120;

export function redact(text) {
  let out = String(text || "").replace(/\s+/g, " ").trim();
  for (const [re, with_] of REDACTIONS) out = out.replace(re, with_);
  return out.length > MAX_QUOTE ? `${out.slice(0, MAX_QUOTE - 1)}…` : out;
}

// The trailing window, as non-empty lines in screen order: hosts pad with blank lines, and
// what matters is how far up from the bottom a line is drawn, not how many blanks are below it.
function tail(screen, window = WINDOW_LINES) {
  return String(screen || "")
    .split("\n")
    .map((l) => l.replace(/\s+$/, ""))
    .filter((l) => l.trim())
    .slice(-window);
}

// One option of a numbered choice: "1. Yes, switch", with whatever glyph the host puts in
// front of the selected one. The number is captured so a run can be checked for 1, 2, 3 in
// order; a transcript's numbered list rarely starts at 1 right above the input box, and a
// dialog always does.
const OPTION_RE = /^[\s|│┃▌>*•·]*(?:[❯›▸▶→]\s*)?([1-9])[.)]\s+(\S.*)$/;
// The glyph a host draws on the option it would pick if Enter were pressed now. Its presence
// is what separates a live choice from a list of numbered text.
const CARET_RE = /^[\s|│┃▌>*•·]*[❯›▸▶→]\s*[1-9][.)]\s/;
// A host's own instruction for answering a choice.
const SELECT_HINT_RE = /(press\s+enter|enter\s+to\s+(?:select|confirm|choose|continue)|esc\s+to\s+(?:cancel|dismiss|skip|go back)|↑\/?↓|arrow keys|select an option|choose an option)/i;

// A numbered choice drawn over the input box, or null. Three things have to hold: options
// numbered from 1 in order, at least two of them, and corroboration that they are a live
// choice rather than numbered prose — a caret on one option, a host hint for answering, or a
// question immediately above them. The corroboration is what keeps a host's own start-up
// banner ("Tips for getting started: 1. … 2. …") from stopping every run on a fresh pane.
export function numberedChoice(screen, window = WINDOW_LINES) {
  const lines = tail(screen, window);
  const options = [];
  let caret = false;
  let first = -1;
  let skipped = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(OPTION_RE);
    if (!m) {
      // An option's text can wrap onto the next line, so a run survives a couple of lines
      // that are not options themselves and ends only when the gap is wider than that.
      if (options.length && ++skipped > 2) break;
      continue;
    }
    skipped = 0;
    const n = Number(m[1]);
    if (!options.length) {
      if (n !== 1) continue; // a run that does not start at 1 is not a dialog's option list
      first = i;
    } else if (n !== options.length + 1) {
      break;
    }
    options.push(m[2].trim());
    caret = caret || CARET_RE.test(lines[i]);
  }
  if (options.length < 2) return null;
  const above = lines.slice(Math.max(0, first - 3), first);
  const title = above.filter((l) => !/^\s*[─━═–—_]{3,}\s*$/.test(l)).at(-1) || "";
  const asked = /\?\s*$/.test(title);
  const hint = lines.some((l) => SELECT_HINT_RE.test(l));
  if (!caret && !hint && !asked) return null;
  return { title: title.trim(), options };
}

function lastMatch(text, re) {
  const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
  let m;
  let last = null;
  while ((m = g.exec(text)) !== null) last = m;
  return last;
}

// A host that draws its own labelled model line answers which model the next prompt would run
// on. The label has to be the host's — `model:` at the start of a line, behind nothing but
// frame glyphs — because the relay's own prompts and a Spartan envelope both put the word
// "model" on the screen, and a handoff's "- Model: …" row is a recommendation, not the running
// session. That is why the leading class excludes `-`.
const LABELLED_MODEL_RE = /^[\s|│┃▌>*•·]*model\s*[:=]\s*([A-Za-z0-9][\w.-]{0,63})/im;
const SWITCHED_MODEL_RE = /\b(?:switched|changed)\s+(?:the\s+)?model\s+to\s+["']?([A-Za-z0-9][\w.-]{0,63})/i;

function labelledModel(screen) {
  const text = String(screen || "");
  const found = [LABELLED_MODEL_RE, SWITCHED_MODEL_RE].map((re) => lastMatch(text, re)).filter(Boolean);
  // The one drawn last is the current one: a switch notice scrolls in under the header the
  // session started with.
  return found.sort((a, b) => a.index - b.index).at(-1)?.[1] || null;
}

// Codex opens a modal choice when a session nears its usage limit, over the input box, and
// its first option switches the model. The wording is matched as well as the shape because
// this is the dialog that cost three rounds in a real session: it is worth catching even when
// the host redraws it in a shape `numberedChoice` does not recognise.
// Both are anchored to the start of a line, behind nothing but frame glyphs: a dialog draws
// its question as its own line, while an agent writing "approaching the limits of this
// approach" or "should I switch to the new API?" in its answer has the words mid-sentence.
const CODEX_LIMIT_RE = /^[\s|│┃▌>*•·❯›]*approaching[^\n]{0,40}\blimits?\b/i;
const CODEX_SWITCH_RE = /^[\s|│┃▌>*•·❯›]*switch to\b[^\n?]{0,80}\?/i;

function codexDialog(screen) {
  const line = tail(screen, WINDOW_LINES * 2).find((l) => CODEX_LIMIT_RE.test(l) || CODEX_SWITCH_RE.test(l));
  if (line) return { title: line.trim(), options: [] };
  return numberedChoice(screen);
}

// The questions a host asks while it opens: whether a folder is trusted. Their options carry no
// numbers, so `numberedChoice` does not see them, and herdr can report the session idle while
// one is open. Each reader is anchored to the bottom of the screen: the question's own last
// lines have to be the last thing drawn. An input box or a footer below them means the words
// are transcript, such as an agent quoting the question.
//
// The title is always one of the fixed headings here, never a line taken from the screen,
// because the lines around it hold the folder's path.
const YES_NO_RE = /^\s*([❯›▸▶→]\s*)?(Yes|No)\b/;
const FOOTER_LINES = 8; // how many lines a footer can wrap over in a narrow pane

// Compared without white space, so it does not matter where a narrow pane wrapped the footer.
// The second one is what the first becomes once text was typed over the question.
const CLAUDE_FOOTERS = [/^entertoconfirm·escto(?:exit|cancel)$/i, /^toaddit,press[^─━│]{1,240}·esctoexit$/i];
const CLAUDE_HEADINGS = ["Trust this folder?", "Adding a new directory:"];
const HEADING_LINES = 30;

function claudeQuestion(screen) {
  const lines = tail(screen, SCREEN_LINES);
  for (let n = 1; n <= FOOTER_LINES && n + 2 <= lines.length; n++) {
    const footer = lines.slice(-n).join("").replace(/\s+/g, "");
    if (!CLAUDE_FOOTERS.some((re) => re.test(footer))) continue;
    const at = lines.length - n - 2;
    const options = lines.slice(at, at + 2).map((l) => l.match(YES_NO_RE));
    if (options.some((o) => !o) || options[0][2] === options[1][2]) return null;
    if (options.filter((o) => o[1]).length !== 1) return null;
    const heading = lines.slice(Math.max(0, at - HEADING_LINES), at).map((l) => l.trim()).findLast((l) => CLAUDE_HEADINGS.includes(l));
    return { title: heading || "a question to answer with Yes or No", options: lines.slice(at, at + 2).map((l) => l.trim()) };
  }
  return null;
}

const GROK_HEADING = "Do you trust the contents of this directory?";
const GROK_QUESTION_LINES = 8; // the heading and the path, which can both wrap

function grokQuestion(screen) {
  const lines = tail(screen).map((l) => l.trim());
  if (/^Grok Build\s+\d+(?:\.\d+)+(?:\s+\[[\w.-]+\])?$/.test(lines.at(-1) || "")) lines.pop();
  if (!/^Yes, proceed\s+y$/.test(lines.at(-2) || "") || !/^No, quit\s+n$/.test(lines.at(-1) || "")) return null;
  const above = lines.slice(0, -2).slice(-GROK_QUESTION_LINES).join("").replace(/\s+/g, "");
  if (!above.includes(GROK_HEADING.replace(/\s+/g, ""))) return null;
  return { title: GROK_HEADING, options: lines.slice(-2) };
}

// A host can drop the Enter that should submit a pasted prompt, leaving the prompt in its
// input box: collapsed into a placeholder such as Cursor's "[Pasted text #3 +6 lines]", or
// shown in full. Cursor draws the input box between a line of ▄ and a line of ▀; an idle box
// holds only its hint, such as "→ Add a follow-up".
const IDLE_INPUT_HINTS = /^(?:→\s*)?(?:Add a follow-up|Plan, search, build anything|Ask, edit, or run anything)?$/i;

// What the host's input box holds, or null when no box is drawn in this reading. Only the box
// counts: a prompt the host already accepted is drawn into the transcript under the same
// collapsed placeholder, so a placeholder anywhere on the screen says nothing about whether
// anything is waiting to be sent.
export function inputBoxContent(screen) {
  const text = screen || "";
  const lines = text.split("\n");
  let bottom = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^\s*▀{10,}\s*$/.test(lines[i])) {
      bottom = i;
      break;
    }
  }
  if (bottom < 0) return null;
  let top = -1;
  for (let i = bottom - 1; i >= 0; i--) {
    if (/^\s*▄{10,}\s*$/.test(lines[i])) {
      top = i;
      break;
    }
  }
  if (top < 0) return null;
  return lines.slice(top + 1, bottom).map((l) => l.replace(/ctrl\+c to stop/i, "").trim()).filter(Boolean).join(" ");
}

// An input box with something in it that is not the host's own hint. This is the strict
// reading, used to refuse to type and to report a round that never started, so it consults
// nothing but the box.
export function inputBoxBusy(screen) {
  const content = inputBoxContent(screen);
  return content !== null && !IDLE_INPUT_HINTS.test(content);
}

// The lenient reading, used only to decide whether to press the Enter a host dropped. A
// collapsed placeholder anywhere in the reading counts here: pressing Enter on a pane whose
// prompt was already accepted costs an empty submission, while missing the dropped Enter
// costs the round, and this is only ever asked after herdr has reported the prompt stalled.
//
// A host with a reader of its own is read strictly instead: there the Enter is pressed only when
// the box holds the whole `prompt` the relay sent.
export function hasPendingPaste(screen, { kind = null, prompt = "" } = {}) {
  const { holdsPrompt } = hostScreen(kind);
  if (holdsPrompt) return holdsPrompt(screen, prompt);
  return /\[Pasted text #\d+[^\]]*\]/.test(screen || "") || inputBoxBusy(screen);
}

// Antigravity CLI draws its input box as a ">" line between two rules, with one footer line below.
// A question replaces the box, and ends with a row of keys above "esc to cancel". Everything here
// is compared without white space, so it does not matter where a narrow pane wrapped it.
const AGY_RULE_RE = /^\s*─{20,}\s*$/;
const AGY_KEYS_RE = /^[↑↓/]*Navigate·(?:tabAmend|ffulldiff|enterConfirm|enterSelect·escSkip)[^─]{0,120}$/i;
const AGY_TRUST = "Do you trust the contents of this project?";
const AGY_QUESTION = "a question to answer in the pane";
// What an empty box shows. Text that is not one of these is taken for unsent text.
// A narrow pane cuts a hint and ends it with three dots.
const AGY_IDLE_HINTS = ["Plan mode: research & plan only (shift+tab to cycle)", "Accept-edits mode: file edits auto-approved (shift+tab to cycle)"].map(squash);
function agyIdleHint(content) {
  const text = squash(content);
  const [, cut] = text.match(/^(.*mode:.+)\.\.\.$/) || [];
  return !text || AGY_IDLE_HINTS.some((hint) => hint === text || (cut && hint.startsWith(cut)));
}

function squash(text) {
  return String(text).replace(/\s+/g, "");
}

// The input box and what is below it, when they are the last things drawn, or null. What runs in
// the background is listed between the box and one more rule, a line for each.
function agyBox(screen) {
  const lines = String(screen || "").split("\n");
  const rules = lines.flatMap((l, i) => (AGY_RULE_RE.test(l) ? [i] : []));
  const bottom = rules.at(-1);
  const between = (from) => lines.slice(rules.at(from) + 1, rules.at(from + 1)).filter((l) => l.trim());
  const listed = rules.length > 2 && /^\s*● /.test(between(-2)[0] || "") ? between(-2) : [];
  const [top, end] = listed.length ? [rules.at(-3), rules.at(-2)] : [rules.at(-2), bottom];
  if (top === undefined || !/^\s{0,2}>(?:\s|$)/.test(lines[top + 1])) return null;
  return {
    content: lines.slice(top + 1, end).join("\n").replace(">", ""),
    listed,
    footer: lines.slice(bottom + 1).map((l) => l.trim()).filter(Boolean),
  };
}

// The right side of the footer: the mode, the model and its effort, then what is running, then a
// word about other sessions that wait for an answer. In a narrow pane agy leaves parts out, and a
// count of what is running is the first to go.
const AGY_MODE = "(?:plan|accept-edits|auto) · [^·]+(?: · (?:none|low|medium|high|xhigh|max))?";
const AGY_OTHERS = "⚑ \\d+ needs? you · \\S+ agents";
const AGY_IDLE_RE = new RegExp(`^(?:${AGY_MODE})?(?: · )?(?:${AGY_OTHERS})?$`);
const AGY_TYPING_RE = new RegExp(`^${AGY_MODE}$`);
const AGY_COUNT_RE = /(?:^|\s)[1-9]\d* (?:subagents?|tasks?(?:\(s\))?)(?=\s|$)/;

// What an idle box says of the background: `busy` when something is listed or counted, `none` when
// nothing is and the footer has a form that was seen, and `unknown` for every other form.
function agyRunning({ listed, footer }) {
  const [, right] = (footer.length === 1 && footer[0].match(/^\? for shortcuts(?:\s+(.*))?$/)) || [null, null];
  if (right === null) return "unknown";
  if (listed.length || AGY_COUNT_RE.test(right || "")) return "busy";
  return AGY_IDLE_RE.test(right || "") ? "none" : "unknown";
}

function agyBackground(screen) {
  const box = agyBox(screen);
  return box ? agyRunning(box) : "unknown";
}

function agyDialog(screen) {
  const lines = tail(screen, SCREEN_LINES);
  for (let n = 1; n <= FOOTER_LINES && n <= lines.length; n++) {
    const keys = squash(lines.slice(-n).join(""));
    if (!AGY_KEYS_RE.test(keys)) continue;
    const above = squash(lines.slice(0, -n).slice(-HEADING_LINES).join(""));
    return { title: /·enterConfirm/i.test(keys) && above.includes(squash(AGY_TRUST)) ? AGY_TRUST : AGY_QUESTION, options: [] };
  }
  const box = agyBox(screen);
  const typing = box?.footer.length === 1 && AGY_TYPING_RE.test(box.footer[0]);
  if (box && (typing || agyRunning(box) !== "unknown" || /^esc to cancel\b/.test(box.footer[0] || ""))) return null;
  return numberedChoice(screen) && { title: AGY_QUESTION, options: [] };
}

function agyPendingPrompt(screen) {
  const box = agyBox(screen);
  return Boolean(box) && !agyIdleHint(box.content);
}

// A collapsed paste does not say whose text it holds, and a part of the prompt is not the prompt,
// so only the whole of it counts, in a box whose footer is known. While the box holds text, the
// footer shows the mode, the model and the effort, and nothing before them.
function agyHoldsPrompt(screen, prompt) {
  const { footer } = agyBox(screen) || {};
  return agyBoxHolds(screen, prompt) && footer.length === 1 && AGY_TYPING_RE.test(footer[0]);
}
// The same whatever the footer says, for a caller that has to tell a sent prompt from an unsent one.
function agyBoxHolds(screen, prompt) {
  const box = agyBox(screen);
  return Boolean(box && squash(prompt)) && squash(box.content) === squash(prompt);
}

// The mode the footer names, idle or with text in the box, or null for any footer but those two.
const AGY_NAMED_RE = new RegExp(`^(?:\\? for shortcuts\\s+)?(?=(plan|accept-edits|auto) )${AGY_MODE}(?: · ${AGY_OTHERS})?$`);
function agyMode(screen) {
  const { footer } = agyBox(screen) || {};
  return (footer?.length === 1 && footer[0].match(AGY_NAMED_RE)?.[1]) || null;
}

// What a session prints above its first prompt is a header beside a logo, with the account that is
// signed in. It is no part of a round's response, so all of it is left out of what is kept. When
// the pane changes its width it is drawn again further down, in a narrow pane without the logo:
// then it is the version alone on a line, with the account, the model and the folder below it.
const AGY_VERSION_RE = /^\s*Antigravity CLI \d[\w.-]*\s*$/;
const AGY_HEADER_LINES = 4;
function agyTranscript(output) {
  const lines = String(output || "").split("\n");
  const first = lines.findIndex((l, i) => AGY_RULE_RE.test(l) && /^\s{0,2}>(?:\s|$)/.test(lines[i + 1] || ""));
  let left = 0;
  const kept = lines.slice(Math.max(first, 0)).filter((l) => {
    if (AGY_VERSION_RE.test(l)) left = AGY_HEADER_LINES;
    else if (!l.trim()) left = 0;
    return !(left-- > 0) && !/^\s*[▀▄█▌▐]/.test(l);
  });
  return kept.join("\n");
}

// The generic reader: the dialog shape every host in the table draws some version of, the
// pending-prompt shapes seen in real panes, and no model line, because a model line is only
// usable when the host labels it.
const GENERIC = {
  dialog: (screen) => numberedChoice(screen),
  model: () => null,
  pendingPrompt: (screen) => inputBoxBusy(screen),
};

// Per host kind, keyed as the host table's `kind` is. A kind listed here with the generic
// reader is a deliberate placeholder: it is where that host's own shapes go once a run has
// shown them, and listing it keeps the next shape from being added to the generic reader,
// where it would be applied to every other host as well.
export const HOST_SCREENS = {
  // Codex: the usage-limit dialog that this guard exists for, and a labelled model line in
  // its session header and its /status output.
  codex: { ...GENERIC, dialog: codexDialog, model: labelledModel },
  // Claude Code: its two questions about trusting a folder, and numbered permission choices,
  // which the generic shape covers. No model line is read: its footer does not label one in a
  // shape worth betting a stop on.
  claude: { ...GENERIC, dialog: (screen) => claudeQuestion(screen) || numberedChoice(screen) },
  // Cursor: numbered choices, plus the input box whose dropped Enter `hasPendingPaste` finds.
  cursor: { ...GENERIC },
  // Grok: its question about trusting a directory, plus numbered choices.
  grok: { ...GENERIC, dialog: (screen) => grokQuestion(screen) || numberedChoice(screen) },
  // Antigravity: its questions, its input box, and what its footer says is still running. No model
  // line is read: the footer shows a display name, not the identifier a binding writes.
  agy: { ...GENERIC, dialog: agyDialog, pendingPrompt: agyPendingPrompt, holdsPrompt: agyHoldsPrompt, boxHolds: agyBoxHolds, mode: agyMode, background: agyBackground, transcript: agyTranscript },
};

export function hostScreen(kind) {
  return HOST_SCREENS[kind] || GENERIC;
}

// Why the screen of a read-only session does not show that it still is one, or null. Only for a
// host whose footer names its mode, which the human can change with one key.
export function modeRefusal(kind, screen) {
  if (hostScreen(kind).mode(screen) === "plan") return null;
  return "the footer of its pane does not say that it is in the mode `plan`. Make that pane wider, answer what waits in other agy sessions, then run the same command again";
}

// Whether herdr's `idle` or `done` is not enough to call a round of this kind finished, because the
// host is at its prompt while a subagent or a task goes on.
export const watchesBackground = (kind) => Boolean(hostScreen(kind).background);

// What the screen says of work in the background: `none`, `busy` or `unknown`. A screen that is
// empty, could not be read or is not recognised is `unknown`, never `none`.
export function backgroundWork(kind, screen) {
  return watchesBackground(kind) ? hostScreen(kind).background(screen) : "none";
}

// Whether a model named on a screen is the model a binding asked for.
//
// Hosts do not draw model identifiers the way a binding writes them: a vendor or client prefix
// is dropped, a display name is spaced and capitalised, a full identifier gains a date. What
// they do keep is the end of the name, which is where a model's variant lives — the `-mini`
// Codex offers to switch to, a `-max`, a `-fast`. So the two agree when the screen's name is
// the *end* of the bound one, with only a prefix dropped, or when the bound name is the start
// of the screen's with nothing but digits added. Anything else is a different variant, which
// is the case this whole guard exists for: plain containment would call `gpt-x-mini` the same
// model as `gpt-x`, and the round the relay is protecting is exactly the one that would then
// run on the mini.
//
// A model nothing is known about on either side is never a mismatch, so an unbound round and
// a host that draws no model line both pass.
export function sameModel(bound, onScreen) {
  if (!bound || !onScreen) return true;
  const n = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, "");
  const a = n(bound);
  const b = n(onScreen);
  if (!a || !b) return true;
  if (a === b || a.endsWith(b)) return true;
  return b.startsWith(a) && /^\d*$/.test(b.slice(a.length));
}

// A session's output as it may be kept: without a header that names the account, for a host that
// prints one.
export function keptOutput(kind, output) {
  const { transcript } = hostScreen(kind);
  return transcript ? transcript(output) : output;
}

// Why the relay must not type into this pane, or null when nothing speaks against it.
// `model` is the model the round is bound to, or null when the round has no binding and the
// host's default model applies, in which case nothing on the screen can disagree with it.
export function screenGuard({ kind, screen, model = null }) {
  if (screen === null || screen === undefined) return null; // a read that failed is not evidence
  const host = hostScreen(kind);
  const dialog = host.dialog(screen);
  if (dialog) return { reason: "dialog", says: redact(dialog.title || dialog.options[0] || "an unnamed choice") };
  const onScreen = host.model(screen);
  if (!sameModel(model, onScreen)) return { reason: "model", says: redact(onScreen), wanted: model };
  if (host.pendingPrompt(screen)) return { reason: "input", says: null };
  return null;
}

// The one line a question asked by a session that is still opening is announced with. `title` is
// null when the multiplexer says the session waits and the screen shows nothing recognised.
export function startupNotice({ agent, title }) {
  return `${agent.name} (${agent.host}, pane ${agent.pane}) ${title ? `asks "${title}"` : "waits for your answer"} while it opens. Answer it in that pane; nothing is typed until then, and the relay goes on by itself`;
}

// The stop line for a session that ended while such a question was open.
export function startupEnded({ agent, title }) {
  return `${agent.host} session ${agent.name} ended while it was opening, after it ${title ? `asked "${title}"` : "waited for an answer"} in pane ${agent.pane}. Nothing was sent. If you want it to work in that folder, start the host there once, trust the folder, and run the same command again.`;
}

// The one line a refusal is announced with, for a human who is not watching the relay pane.
// It names the pane and what was seen, and nothing else: a notification is read on a lock
// screen, so it carries no more of the host's screen than the stop line already quotes.
export function guardNotice({ guard, agent }) {
  const where = `${agent.name} (${agent.host}, pane ${agent.pane})`;
  if (guard.reason === "dialog") return `${where} has a choice open and was not prompted: "${guard.says}"`;
  if (guard.reason === "model") return `${where} names model "${guard.says}", not the bound "${guard.wanted}"; it was not prompted`;
  return `${where} already holds unsent text in its input box and was not prompted`;
}

// The stop line for a refusal. `typed` says which side of the prompt the relay is on, because
// the two readings mean different things to the human: before, the round has not been sent and
// nothing is lost; after, the round was sent into a pane that has since shown a dialog or
// changed model, so whether it ran at all is now the question.
export function guardStop({ guard, agent, id, typed = false }) {
  const where = `${agent.host} session ${agent.name} (pane ${agent.pane})`;
  const rerun = "then run the same command again to resume";
  const misread = ` If pane ${agent.pane} holds no dialog, this is a misreading of its screen: rerun with --no-pane-guard.`;
  if (guard.reason === "dialog") {
    return typed
      ? `${id}'s prompt went to ${where}, and that pane now has a choice open: "${guard.says}". The round may have been typed into it, and its Enter may have answered it, so whether the round ran — and on which model — is unknown. Read the pane, answer the choice, ${rerun}.${misread}`
      : `${id} was not sent: ${where} has a choice open over its input box: "${guard.says}". A prompt typed there is swallowed and its Enter answers the choice, so the relay did not type it. Answer it in pane ${agent.pane}, ${rerun}.${misread}`;
  }
  if (guard.reason === "model") {
    return typed
      ? `${id}'s prompt went to ${where}, whose status line now names model "${guard.says}" instead of the bound "${guard.wanted}". The round may have run on a model this repository did not choose, or have been swallowed by whatever switched it. Read the pane, put the session back on "${guard.wanted}", ${rerun}.`
      : `${id} was not sent: ${where} names model "${guard.says}" on its status line, but this round is bound to "${guard.wanted}". Put the session back on the bound model, or change the binding in AGENTS.md, ${rerun}.`;
  }
  return typed
    ? `${id}'s prompt is still sitting unsent in the input box of ${where}, so the round never started. Submit or clear it in pane ${agent.pane}, ${rerun}.`
    : `${id} was not sent: the input box of ${where} already holds unsent text, which a prompt typed now would be appended to. Submit or clear it in pane ${agent.pane}, ${rerun}.`;
}
