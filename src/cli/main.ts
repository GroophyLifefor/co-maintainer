/** CLI dispatch only. Each branch parses nothing itself beyond `args[0]` and
 * calls straight into a command or a service. */
import { withoutValue } from "../errors.ts";
import { runLoginLink } from "./commands/login_link.ts";
import { parseArgs } from "./args.ts";
import { runServe } from "./commands/serve.ts";
import { runImportState } from "./commands/import_state.ts";
import { runRollback } from "./commands/rollback.ts";
import { runSet } from "./commands/set.ts";
import { runOAuth } from "./commands/oauth.ts";
import { runConfig } from "./commands/config.ts";
import { runView } from "./commands/view.ts";
import { runClear } from "./commands/clear.ts";
import { runUninstall } from "./commands/uninstall.ts";
import { runProbe } from "./commands/probe.ts";
import { runMcp } from "./commands/mcp.ts";
import { runEstimate } from "./commands/estimate.ts";
import { runAdd } from "./commands/add.ts";
import { runReviewFromCli } from "./commands/review.ts";
import { runExtensionCommand } from "../extensions/command.ts";
import { runInitOrRemake } from "../services/setup.ts";
import { isServerless } from "../local/serverless.ts";
import { runServerlessInit } from "../local/serverless_init.ts";
import { VERSION } from "../version.ts";
import { CliError, EXIT_RUNTIME, EXIT_USAGE, exitWith } from "./error.ts";
import { ExtractionFailedError } from "../errors.ts";
import { ANSWER_FAILURE_CAUSE } from "../review/failed_answer.ts";
import {
  findCommand,
  renderCommandHelp,
  renderGlobalHelp,
  unknownCommandMessage,
} from "./commands/registry.ts";

/** Every command's help is rendered from the registry, so a new flag cannot
 * drift out of it. `help <command>`, `<command> --help` and `<command> -h` all
 * land here and all exit 0. */
function printHelpFor(name: string): void {
  const help = renderCommandHelp(name);
  console.log(help ?? renderGlobalHelp());
  exitWith(0);
}

/** True when the help was printed and `run` should stop. */
function handleHelp(args: string[]): boolean {
  const first = args[0];
  if (first === "help") {
    const target = args.find((arg) => !arg.startsWith("-") && arg !== "help");
    if (target) printHelpFor(target);
    else {
      console.log(renderGlobalHelp());
      exitWith(0);
    }
    return true;
  }
  if (first === "--help" || first === "-h") {
    console.log(renderGlobalHelp());
    exitWith(0);
    return true;
  }
  // `<command> --help` without a repo: `serve --help` and `set --help` must not
  // reach their handlers, which would start a server or demand a flag.
  if (first && (args.includes("--help") || args.includes("-h"))) {
    const spec = findCommand(first);
    if (spec) {
      printHelpFor(first);
      return true;
    }
  }
  return false;
}

export async function run(args: string[]): Promise<void> {
  if (handleHelp(args)) return;
  if (args[0] === "-v" || args[0] === "--version" || args[0] === "version") {
    if (args.length > 1) {
      throw new CliError(
        "unknown_option",
        `Unknown option: ${withoutValue(args[1]!)}`,
        "co-maintainer version takes no options.",
        EXIT_USAGE,
      );
    }
    console.log(VERSION);
    return;
  }
  if (args[0] === "set") {
    await runSet(args.slice(1));
    return;
  }
  if (args[0] === "oauth") {
    await runOAuth(args.slice(1));
    return;
  }
  if (args[0] === "config") {
    await runConfig(args.slice(1));
    return;
  }
  if (args[0] === "view") {
    await runView(args.slice(1));
    return;
  }
  if (args[0] === "clear") {
    await runClear(args.slice(1));
    return;
  }
  if (args[0] === "uninstall") {
    await runUninstall(args.slice(1));
    return;
  }
  if (args[0] === "serve") {
    await runServe(args.slice(1));
    return;
  }
  if (args[0] === "rollback") {
    await runRollback(args.slice(1));
    return;
  }
  if (args[0] === "import-state") {
    await runImportState(args.slice(1));
    return;
  }
  if (args[0] === "login-link") {
    await runLoginLink(args.slice(1));
    return;
  }
  if (args[0] === "mcp") {
    await runMcp(args.slice(1));
    return;
  }
  if (args[0] === "review") {
    await runReviewFromCli(args.slice(1));
    return;
  }
  if (args[0] === "extension") {
    const sub = args[1];
    if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
      console.log(renderCommandHelp("extension"));
      return;
    }
    await runExtensionCommand(args.slice(1));
    return;
  }
  // An unknown command is a usage error with a suggestion, and it must resolve
  // through the registry so hidden aliases still work.
  if (args[0] && !args[0].startsWith("-") && !findCommand(args[0])) {
    throw new CliError("usage", unknownCommandMessage(args[0]));
  }
  const options = await parseArgs(args);
  if (options.command === "probe") await runProbe(options);
  else if (options.command === "estimate") await runEstimate(options);
  else if (options.command === "add") await runAdd(options);
  else if (options.command === "init" && isServerless()) {
    await runServerlessInit(options);
  } else await runInitOrRemake(options);
}

/** The single place a CLI error turns into output and an exit code.
 * The message's first line and the optional `Hint:` line keep the 0.4.13
 * shape. With `--json` the error goes to stdout as `schemaVersion 1` JSON, the
 * same shape local review already used. The exit goes through `exitWith`,
 * which sets `exitCode` and lets open handles drain instead of calling
 * `process.exit`. */
export function reportCliError(error: unknown): void {
  const cli =
    error instanceof CliError
      ? error
      : new CliError(
          "runtime",
          error instanceof Error ? error.message : String(error),
          undefined,
          EXIT_RUNTIME,
        );
  if (process.argv.includes("--json")) {
    // A failed model answer is also named on stderr, where a CI log shows it.
    // A remote failure arrives with the server's message and another code.
    if (Object.values(ANSWER_FAILURE_CAUSE).includes(cli.message)) {
      console.error(`[error] ${cli.message}`);
    }
    console.log(
      JSON.stringify({
        schemaVersion: 1,
        ok: false,
        error: {
          code: cli.code,
          message: cli.message,
          hint: cli.hint,
          ...(cli instanceof ExtractionFailedError
            ? { units: cli.units, failed: cli.failed }
            : {}),
        },
        exitCode: cli.exitCode,
      }),
    );
  } else {
    console.error(`[error] ${cli.message}`);
    if (cli.hint) console.error(`Hint: ${cli.hint}`);
  }
  exitWith(cli.exitCode);
}
