// Screens of Antigravity CLI, for the tests that read them.
const rule = (width) => "─".repeat(width);
const PLAN = "plan · Gemini Neon · high";

// The input box as the last thing drawn: what it holds, what is listed as running below it, and
// the footer.
export const box = (content = "", { left = "? for shortcuts", right = PLAN, width = 98, above = "● Done.", listed = [] } = {}) => {
  const footer = right ? `${left}${" ".repeat(Math.max(2, width - left.length - right.length))}${right}` : left;
  const running = listed.length ? `${listed.map((l) => `  ● ${l}`).join("\n")}\n${rule(width)}\n` : "";
  return `${above}\n\n${rule(width)}\n> ${content}\n${rule(width)}\n${running}${footer}\n`;
};
export const HINT = "Plan mode: research & plan only (shift+tab to cycle)";
export const IDLE = box();
export const HINTED = box(HINT);
export const EDITS = box("", { right: "accept-edits · Gemini Neon · high" });
export const EDITS_HINT = "Accept-edits mode: file edits auto-approved (shift+tab to cycle)";
export const EDITS_HINTED = box(EDITS_HINT, { right: "accept-edits · Gemini Neon · high", width: 108 });
// What a session starts with: the shell's line, and a header that names the account.
export const HEADER = `$ agy --mode plan --sandbox

      ▄▀▀▄        Antigravity CLI 1.6.4
     ▀▀▀▀▀▀       someone@example.invalid (A plan)
    ▀▀▀▀▀▀▀▀      Gemini Neon (High)
   ▄▀▀    ▀▀▄     /path/to/code
  ▄▀▀      ▀▀▄

`;
export const WIDE = box("", { width: 140 });
// A notice agy shows above the box of a new session, until it is dismissed.
export const NOTICE = box(HINT, { above: " ┃ Introducing Some Model\n ┃ A line about it.\n ┃ esc to dismiss" });
export const WORKING = box("", { left: "esc to cancel", above: "⣾ Reading the file" });
const OTHERS = "⚑ 1 needs you · alt+[ agents";
export const OTHER_WAITS = box("", { right: `${PLAN} · ${OTHERS}` });
export const OTHER_WAITS_NARROW = box("", { right: OTHERS, width: 57 });
export const CUT = { plan: "Plan mode: research & plan only (shift+t...", edits: "Accept-edits mode: file edits auto-approved (shift+t..." };
// Something in the background. A narrow footer does not count it: there only the list says it.
const AGENT = "Agent(self: Background Shell Runner)";
export const SUBAGENT = box("", { listed: [`${AGENT} · Gemini Neon  Waiting for 1 background task · 7s`], right: `${PLAN} · 1 subagent · /agents` });
export const TASK = box("", { listed: ["[09:56:11] sleep 75; date > task-done.txt running"], right: `${PLAN} · 1 task(s) · /tasks` });
export const NARROW_SUBAGENT = box("", { listed: [`${AGENT}  Waitin... · 33s`], width: 57 });
export const NARROW_BOTH = box("", { listed: [`${AGENT}  Working · 4s`, "[10:05:53] sleep 30 running"], width: 57 });
export const SHORT = NARROW_BOTH.replace(/ {2}● \[.*/, "  ↓ 2 more"); // a pane of few rows
export const COUNTED = box("", { right: `${PLAN} · 2 subagents · /agents` });
export const BUSY = { SUBAGENT, TASK, NARROW_SUBAGENT, NARROW_BOTH, SHORT, COUNTED };
export const STRANGE = box("", { right: `${PLAN} · 1 something` });

const mode = (right, width) => `${" ".repeat(width - right.length)}${right}`;
export const TRUST = `Accessing workspace:

/path/to/code

Do you trust the contents of this project?

Antigravity CLI requires permission to read, edit, and execute files here.

> Yes, I trust this folder
  No, exit

  ↑/↓ Navigate · enter Confirm
${mode(PLAN, 98)}
`;
const cancel = (width, right = `${PLAN} · ${OTHERS}`) => `esc to cancel${mode(right, width - 13)}`;
export const COMMAND = `Command
${rule(98)}

Requesting permission for:
   echo x > file.txt

Run this command?
> 1. Yes, run command
  2. Yes, and always allow in this conversation for commands that start with 'echo x > file.txt'
  3. Yes, and always allow for commands that start with 'echo x > file.txt' (Persist to settings.json)
  4. No, cancel

  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command
${cancel(98)}
`;
export const COMMAND_NARROW = `Command
${rule(57)}

Requesting permission for:
   echo x > file.txt

Run this command?
  1. Yes, run command
  2. Yes, and always allow in this conversation for
commands that start with 'echo x > file.txt'
  3. Yes, and always allow for commands that start with
'echo x > file.txt' (Persist to settings.json)
> 4. No, cancel

  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command
${cancel(57, OTHERS)}
`;
export const FILE = `Create file
${rule(98)}
/path/to/other/file.txt  +1
  1  +  x

Reason: outside workspace

Allow creation of this file?
  1. Yes, allow creation
  2. Yes, and always allow non-workspace access
> 3. No, deny creation

  ↑/↓ Navigate · tab Amend · f full diff
${cancel(98)}
`;
export const ASKED = `Question
${rule(98)}

Question 1/1: Which colour do you want?

> 1. Red
  2. Blue
  3. Write-in...

  ↑/↓ Navigate · enter Select · esc Skip
${cancel(98)}
`;
export const ASKED_NARROW = ASKED.replace(rule(98), rule(57)).replace(cancel(98), cancel(57, OTHERS));
export const QUESTIONS = { TRUST, COMMAND, COMMAND_NARROW, FILE, ASKED, ASKED_NARROW };

export const NARROW_HEADER = `
  Antigravity CLI 1.6.4
  someone@example.invalid (A plan)
  Gemini Neon (High)
  /path/to/code

`;

// A prompt in the box, broken at `width` as the terminal breaks it. The footer then has no hint.
export const held = (prompt, width = 58) =>
  box(prompt.split("\n").flatMap((line) => line.match(new RegExp(`.{1,${width}}`, "g")) || [""]).join("\n  "), { left: "" });
