// Screens the tests share: the questions a host asks while it opens, and ordinary panes.
export const FOLDER = ` Trust this folder?
 /path/to/code
 Files here can run code without asking.
 Learn more: https://code.claude.com/docs/en/permissions
 ❯ No, exit
   Yes, I trust this folder
 enter to confirm · esc to cancel
`;

const adding = (options, footer) => ` Adding a new directory:
 /path/to/ops/project
 This directory is part of the repository at
 /path/to/ops. Trusting it trusts that whole
 repository, including its other worktrees and subdirectories.
 This session hasn't worked here before. Is this a directory you created or one you trust?
 Your answer holds for this session. Starting Claude Code in this
 directory and trusting it there lasts, and covers its whole
 repository or everything below it.
 Learn more
${options}
${footer}
`;
export const ADDED = adding(" ❯ No, start without it\n   Yes, add it", " enter to confirm · esc to exit");
// The same question once text was typed over it, wrapped as a pane of 60 columns wraps it.
export const ADDED_TYPED = adding(
  " ❯ No, start without it\n   Yes, add it",
  " To add it, press ↓ to Yes, then Enter (your text is kept) ·\n To start without it, press ↓ ↑, then Enter (your text is\n dropped) · esc to exit",
);

export const DIRECTORY = `

             Do you trust the contents of this directory?
                    /path/to/code

             Yes, proceed                 y
             No, quit                     n

                                          Grok Build  1.0.116 [stable]
`;

export const QUESTIONS = { FOLDER, ADDED, ADDED_TYPED, DIRECTORY };

const rule = "─".repeat(60);
// Each host's ordinary screen, with `above` in its transcript.
export const ORDINARY = {
  claude: (above = "") => `● Ran the checks.\n${above}\n${rule}\n❯ \n${rule}\n  ⏵⏵ accept edits on (shift+tab to cycle) · esc to interrupt\n`,
  codex: (above = "") => `• Ran npm test\n${above}\n› Describe a task\n  ⏎ send   ⌃J newline   ⌃T transcript\n`,
  cursor: (above = "") => `  Done.\n${above}\n ${"▄".repeat(40)}\n  → Add a follow-up\n ${"▀".repeat(40)}\n  Auto   Run Everything\n`,
  grok: (above = "") => `  Done.\n${above}\n╭${rule}╮\n│ ❯ ${" ".repeat(57)}│\n╰${rule}╯\n  Grok Build  1.0.116 [stable]\n`,
};
