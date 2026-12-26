/** The command registry.
 *
 * One place that knows every command, its aliases, its usage lines, its flags
 * and its examples. Everything the user reads as help is rendered from here,
 * so a flag cannot drift out of the help and a command cannot be documented
 * twice with different wording. It is also the source the command reference is
 * generated from, which is why it is data rather than template strings.
 *
 * Each command's spec lives in its own file under `registry/`, and the flag
 * groups and builders they share are in `registry/flags.ts`. This file keeps
 * the types, the order of COMMANDS (the help order) and the lookups.
 */
import { PROBE_COMMAND } from "./registry/probe.ts";
import { ESTIMATE_COMMAND } from "./registry/estimate.ts";
import { ADD_COMMAND } from "./registry/add.ts";
import { INIT_COMMAND } from "./registry/init.ts";
import { IMPORT_STATE_COMMAND } from "./registry/import_state.ts";
import { SYNC_COMMAND } from "./registry/sync.ts";
import { REVIEW_COMMAND } from "./registry/review.ts";
import { CONFIG_COMMAND } from "./registry/config.ts";
import { MCP_COMMAND } from "./registry/mcp.ts";
import { VIEW_COMMAND } from "./registry/view.ts";
import { CLEAR_COMMAND } from "./registry/clear.ts";
import { UNINSTALL_COMMAND } from "./registry/uninstall.ts";
import { OAUTH_COMMAND } from "./registry/oauth.ts";
import { SET_COMMAND } from "./registry/set.ts";
import { SERVE_COMMAND } from "./registry/serve.ts";
import { EXTENSION_COMMAND } from "./registry/extension.ts";
import { ROLLBACK_COMMAND } from "./registry/rollback.ts";
import { LOGIN_LINK_COMMAND } from "./registry/login_link.ts";
import { VERSION_COMMAND } from "./registry/version.ts";

export type FlagSpec = {
  /** Without the leading dashes, e.g. `include-codebase`. */
  name: string;
  /** The value placeholder when the flag takes one, e.g. `N` in `--port=N`. */
  value?: string;
  default?: string;
  description: string;
};

export type FlagGroup = {
  title: string;
  flags: FlagSpec[];
};

export type CommandSpec = {
  name: string;
  /** Other spellings that run the same handler. Hidden aliases stay out of the
   * global help but still resolve. */
  aliases?: string[];
  /** A hidden command is resolvable but never listed. */
  hidden?: boolean;
  summary: string;
  usage: string[];
  groups: FlagGroup[];
  examples: string[];
  docs?: string;
};

export const COMMANDS: CommandSpec[] = [
  PROBE_COMMAND,
  ESTIMATE_COMMAND,
  ADD_COMMAND,
  INIT_COMMAND,
  SYNC_COMMAND,
  IMPORT_STATE_COMMAND,
  REVIEW_COMMAND,
  CONFIG_COMMAND,
  MCP_COMMAND,
  VIEW_COMMAND,
  CLEAR_COMMAND,
  UNINSTALL_COMMAND,
  OAUTH_COMMAND,
  SET_COMMAND,
  SERVE_COMMAND,
  EXTENSION_COMMAND,
  ROLLBACK_COMMAND,
  LOGIN_LINK_COMMAND,
  VERSION_COMMAND,
];

/** Every name a command answers to, including hidden aliases. */
export function allNames(): string[] {
  const names: string[] = [];
  for (const command of COMMANDS) {
    names.push(command.name, ...(command.aliases ?? []));
  }
  return names;
}

export function findCommand(name: string): CommandSpec | undefined {
  return COMMANDS.find(
    (command) => command.name === name || command.aliases?.includes(name),
  );
}

/** Commands listed in the global help. A hidden alias or command is resolvable
 * but invisible. */
export function visibleCommands(): CommandSpec[] {
  return COMMANDS.filter((command) => !command.hidden);
}

/** The visible command names in help order. Tests and scripts iterate this
 * instead of repeating the list, so a new command cannot be forgotten in one
 * place and present in another. */
export function visibleCommandNames(): string[] {
  return visibleCommands().map((command) => command.name);
}

/** Levenshtein distance, iterative and allocation-light: the help path runs it
 * on every unknown token, and the strings are short. */
export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(
        previous[j]! + 1,
        current[j - 1]! + 1,
        previous[j - 1]! + cost,
      );
    }
    previous = current;
  }
  return previous[b.length]!;
}

/** The closest candidate within `maxDistance`, or undefined. Ties keep the
 * first candidate, which is the declaration order in `COMMANDS`. */
export function closest(
  input: string,
  candidates: string[],
  maxDistance = 2,
): string | undefined {
  let best: string | undefined;
  let bestDistance = maxDistance + 1;
  for (const candidate of candidates) {
    const distance = levenshtein(input.toLowerCase(), candidate.toLowerCase());
    if (distance < bestDistance) {
      bestDistance = distance;
      best = candidate;
    }
  }
  return bestDistance <= maxDistance ? best : undefined;
}

/** A mistyped `--tokn=<secret>` must not reach the terminal or a CI log, so an
 * error names an unknown option without its value. */
export function withoutValue(input: string): string {
  return input.startsWith("-") ? input.replace(/=.*/s, "") : input;
}

/** `prob` becomes `Unknown command: prob. Did you mean probe?`. */
export function unknownCommandMessage(input: string): string {
  const suggestion = closest(input, allNames());
  return suggestion
    ? `Unknown command: ${withoutValue(input)}. Did you mean ${suggestion}?`
    : `Unknown command: ${withoutValue(input)}`;
}

/** `--jsno` becomes `Unknown option: --jsno. Did you mean --json?`.
 *
 * When `command` is given the suggestion is drawn only from that command's own
 * flags, so `review --review-blocking` cannot suggest a flag only `set` takes
 * (N01, found in the beta run). Without a command the whole surface is fair
 * game, which is all `view` and generic parsers need. */
export function unknownOptionMessage(input: string, command?: string): string {
  const flag = input.replace(/^--?/, "").split("=")[0] ?? "";
  const scoped = command === undefined ? undefined : findCommand(command);
  const candidates = scoped
    ? scoped.groups.flatMap((group) => group.flags.map((spec) => spec.name))
    : COMMANDS.flatMap((command) =>
        command.groups.flatMap((group) => group.flags.map((spec) => spec.name)),
      );
  const suggestion = closest(flag, [...new Set(candidates)]);
  return suggestion
    ? `Unknown option: ${withoutValue(input)}. Did you mean --${suggestion}?`
    : `Unknown option: ${withoutValue(input)}`;
}

function renderFlags(groups: FlagGroup[], lines: string[]): void {
  for (const group of groups) {
    if (group.flags.length === 0) continue;
    lines.push("");
    lines.push(`${group.title}:`);
    for (const flag of group.flags) {
      const head = `  --${flag.name}${flag.value ? `=${flag.value}` : ""}`;
      const meta =
        flag.default !== undefined ? ` (default: ${flag.default})` : "";
      // An option too long for the 42-column gutter gets its own line, so
      // its last value never runs into the description.
      if (head.length + 2 > 42) {
        lines.push(head);
        lines.push(`${" ".repeat(42)}${flag.description}${meta}`);
      } else {
        lines.push(`${head.padEnd(42)}${flag.description}${meta}`);
      }
    }
  }
}

/** The global help: every visible command with its one-line summary. */
export function renderGlobalHelp(): string {
  const lines: string[] = [];
  lines.push("Usage: co-maintainer <command> owner/repo [options]");
  lines.push("");
  lines.push("Commands:");
  const commands = visibleCommands();
  // The column follows the longest name, so a long one never touches its
  // summary.
  const width = Math.max(10, ...commands.map((c) => c.name.length + 2));
  for (const command of commands) {
    lines.push(`  ${command.name.padEnd(width)}${command.summary}`);
  }
  lines.push("");
  lines.push("Run co-maintainer help <command> for details.");
  return lines.join("\n");
}

/** One command's help: usage, flags grouped, examples, docs link. */
export function renderCommandHelp(name: string): string | undefined {
  const command = findCommand(name);
  if (!command) return undefined;
  const lines: string[] = [];
  lines.push(`co-maintainer ${command.name}: ${command.summary}`);
  lines.push("");
  lines.push("Usage:");
  for (const usage of command.usage) lines.push(`  ${usage}`);
  renderFlags(command.groups, lines);
  if (command.examples.length > 0) {
    lines.push("");
    lines.push("Examples:");
    for (const example of command.examples) lines.push(`  ${example}`);
  }
  if (command.docs) {
    lines.push("");
    lines.push(`Docs: ${command.docs}`);
  }
  return lines.join("\n");
}

/** A Markdown table cell cannot hold a raw `|`, or the column splits. Escaping
 * it keeps values such as `--auth=gh|pat` in one cell. */
function cell(text: string): string {
  return text.replace(/\|/g, "\\|");
}

/** The registry as markdown, so the command reference can be built from
 * the same data the runtime help uses. */
export function registryToMarkdown(): string {
  const lines: string[] = [];
  for (const command of visibleCommands()) {
    lines.push(`## \`co-maintainer ${command.name}\``);
    lines.push("");
    lines.push(command.summary);
    lines.push("");
    lines.push("```");
    for (const usage of command.usage) lines.push(usage);
    lines.push("```");
    for (const group of command.groups) {
      if (group.flags.length === 0) continue;
      lines.push("");
      lines.push(`### ${group.title}`);
      lines.push("");
      lines.push("| Flag | Default | Description |");
      lines.push("|---|---|---|");
      for (const flag of group.flags) {
        const flagCell = flag.value
          ? `--${flag.name}=${flag.value}`
          : `--${flag.name}`;
        lines.push(
          `| \`${cell(flagCell)}\` | ${cell(flag.default ?? "")} | ${cell(flag.description)} |`,
        );
      }
    }
    lines.push("");
  }
  return lines.join("\n");
}
