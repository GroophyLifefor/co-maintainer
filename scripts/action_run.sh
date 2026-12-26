#!/usr/bin/env bash
# The body of the co-maintainer GitHub Action.
#
# It lives in a script and not in action.yml so that `scripts/action_run.test.ts`
# can run it. The action passes every input as an environment variable, never by
# pasting it into this script, so an input can not become shell code.
#
#   REMOTE_HOST   remote-host input
#   REMOTE_TOKEN  remote-token input
#   REMOTE_BYOK   remote-byok input, may be empty
#   TO_BRANCH     to-branch input, may be empty
#   VERSION       version input, may be empty
#   HEAD_REF      github.head_ref, empty outside a pull request
#   ACTION_PATH   github.action_path
#   EVENT_NAME    github.event_name. On `push` the step reviews the push
#                 (commit watch) instead of a pull request:
#   PUSH_BEFORE   github.event.before
#   PUSH_AFTER    github.event.after
#   REF_NAME      github.ref_name, the pushed branch
#   TIMEOUT_MINUTES  timeout-minutes input, how long a push review is waited on
#   REVIEW_TIMEOUT_MINUTES  review-timeout-minutes input, how long a pull
#                 request review may take before the step fails
#
#   MODE          mode input, `server` (default) or `serverless`
#   COMMAND       command input, `review` (default) or `prepare-fork`
# Serverless mode also reads:
#   MODEL_KEY, PROVIDER, LOW_MODEL_INPUT, HIGH_MODEL_INPUT, BASE_URL  inputs
#   API_URL          github.api_url
#   COMMAND          command input, `review` (default) or `init`
#   GITHUB_TOKEN_INPUT  github-token input, `init` reads the repository with it
#   PR_NUMBER        github.event.pull_request.number, keys the finding state
#   THIS_REPOSITORY  github.repository
#   HEAD_REPOSITORY  the repository of the pull request's head
#   FORK_TOKEN       the run's token, set only for the two stages of a fork
#                    review: `prepare-fork` and `workflow_run`
#
# For tests only: CM_ACTION_PACKAGE replaces `co-maintainer@<version>`,
# CM_ACTION_DRY_RUN prints the command instead of running it, and
# CM_ACTION_MINUTE_MS shortens the minute of a serverless review's limit.
set -euo pipefail

fail() {
  local code="$1" message="$2"
  echo "::error title=co-maintainer::${message}"
  echo "${message}" >&2
  exit "${code}"
}

SECRETS_NOTE="Pull requests from forks do not receive repository secrets, so this step cannot run for them."
REMOTE_HOST="${REMOTE_HOST:-}"
REMOTE_TOKEN="${REMOTE_TOKEN:-}"
REMOTE_BYOK="${REMOTE_BYOK:-}"
TO_BRANCH="${TO_BRANCH:-}"
VERSION="${VERSION:-}"
HEAD_REF="${HEAD_REF:-}"
ACTION_PATH="${ACTION_PATH:-$(cd "$(dirname "$0")/.." && pwd)}"
EVENT_NAME="${EVENT_NAME:-}"
PUSH_BEFORE="${PUSH_BEFORE:-}"
PUSH_AFTER="${PUSH_AFTER:-}"
REF_NAME="${REF_NAME:-}"
TIMEOUT_MINUTES="${TIMEOUT_MINUTES:-10}"

MODE="${MODE:-server}"
MODEL_KEY="${MODEL_KEY:-}"
PROVIDER="${PROVIDER:-openrouter}"
LOW_MODEL_INPUT="${LOW_MODEL_INPUT:-}"
HIGH_MODEL_INPUT="${HIGH_MODEL_INPUT:-}"
BASE_URL="${BASE_URL:-}"
API_URL="${API_URL:-}"
COMMAND="${COMMAND:-review}"

SERVERLESS=""
case "${MODE}" in
  server) ;;
  serverless) SERVERLESS=1 ;;
  *) fail 2 "mode must be server or serverless." ;;
esac
case "${COMMAND}" in
  review | prepare-fork | init) ;;
  *) fail 2 "command must be review, prepare-fork or init." ;;
esac
if [ "${COMMAND}" = "prepare-fork" ]; then
  if [ -z "${SERVERLESS}" ] || [ "${EVENT_NAME}" != "pull_request" ]; then
    fail 2 "command: prepare-fork needs mode: serverless on pull_request."
  fi
fi

# Stage two of a fork review: it runs after the pull request's own workflow.
FORK_REVIEW=""
if [ -n "${SERVERLESS}" ] && [ "${EVENT_NAME}" = "workflow_run" ]; then
  FORK_REVIEW=1
fi

GITHUB_TOKEN_INPUT="${GITHUB_TOKEN_INPUT:-}"
PR_NUMBER="${PR_NUMBER:-}"
INIT=""
if [ "${COMMAND}" = "init" ]; then
  [ -n "${SERVERLESS}" ] || fail 2 "command: init needs mode: serverless."
  INIT=1
fi

if [ -n "${SERVERLESS}" ]; then
  # These checks come before anything is installed or sent to a model.
  if [ "${API_URL%/}" != "https://api.github.com" ]; then
    fail 2 "Serverless CI works with github.com only. On GitHub Enterprise Server use CI with a server: https://docs.co-maintainer.com/docs/ci.html#ci-with-a-server"
  fi
  if [ -n "${INIT}" ]; then
    if [ "${EVENT_NAME}" != "workflow_dispatch" ]; then
      fail 2 "Run command: init on workflow_dispatch."
    fi
    if [ -z "${GITHUB_TOKEN_INPUT}" ]; then
      fail 2 "github-token is empty."
    fi
  else
    case "${EVENT_NAME}" in
      pull_request | pull_request_target | workflow_run) ;;
      *) fail 2 "Serverless CI reviews pull requests only. Run it on pull_request." ;;
    esac
  fi
  # Stage one of a fork review needs no key and installs nothing.
  if [ "${COMMAND}" = "prepare-fork" ]; then
    export GITHUB_TOKEN="${FORK_TOKEN:-}"
    exec node "${ACTION_PATH}/scripts/fork_prepare.ts" \
      "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/co-maintainer-fork"
  fi
  # A head repository that is gone is a fork's.
  if [ -z "${INIT}" ] && [ -z "${FORK_REVIEW}" ] && [ "${HEAD_REPOSITORY:-}" != "${THIS_REPOSITORY:-}" ]; then
    SKIP="This run has no model key for a fork pull request, so it was skipped. The two fork workflows review those: https://docs.co-maintainer.com/docs/ci.html#pull-requests-from-forks-serverless"
    echo "::notice title=co-maintainer::${SKIP}"
    if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
      printf '## co-maintainer review\n\n%s\n' "${SKIP}" >>"${GITHUB_STEP_SUMMARY}"
    fi
    exit 0
  fi
  if [ -z "${MODEL_KEY}" ] && [ "${PROVIDER}" != "openai-compatible" ]; then
    fail 2 "model-key is empty. Add your AI provider key as a repository secret."
  fi
  if [ -z "${LOW_MODEL_INPUT}" ] || [ -z "${HIGH_MODEL_INPUT}" ]; then
    fail 2 "low-model and high-model are required in serverless mode."
  fi
else
  if [ -z "${REMOTE_HOST}" ]; then
    fail 2 "remote-host is empty. ${SECRETS_NOTE}"
  fi
  if [ -z "${REMOTE_TOKEN}" ]; then
    fail 2 "remote-token is empty. ${SECRETS_NOTE}"
  fi
fi

# `::add-mask::` reads one line, so a value with a line break would leak the
# rest into the log. A real token never has one.
SECRETS=(REMOTE_TOKEN REMOTE_BYOK)
if [ -n "${SERVERLESS}" ]; then
  SECRETS=(MODEL_KEY GITHUB_TOKEN_INPUT)
fi
for name in "${SECRETS[@]}"; do
  case "${!name}" in
    *$'\n'* | *$'\r'*) fail 2 "${name//_/-} must be a single line." ;;
  esac
  if [ -n "${!name}" ]; then
    echo "::add-mask::${!name}"
  fi
done

if [ -z "${VERSION}" ]; then
  VERSION="$(node -p "require(process.argv[1]).version" "${ACTION_PATH}/package.json")"
fi
if ! [[ "${VERSION}" =~ ^[0-9A-Za-z][0-9A-Za-z._+-]*$ ]]; then
  fail 2 "version \"${VERSION}\" is not a valid npm version or tag."
fi
PACKAGE="${CM_ACTION_PACKAGE:-co-maintainer@${VERSION}}"

PUSH_MODE=""
if [ "${EVENT_NAME}" = "push" ]; then
  PUSH_MODE=1
  # The shas come from GitHub's event payload, but they still go into an
  # argument, so only a full hex sha is accepted.
  for name in PUSH_BEFORE PUSH_AFTER; do
    if ! [[ "${!name}" =~ ^[0-9a-f]{40}$ ]]; then
      fail 2 "${name//_/-} \"${!name}\" is not a commit sha."
    fi
  done
  if [ -z "${REF_NAME}" ] || [[ "${REF_NAME}" == -* ]]; then
    fail 2 "ref-name \"${REF_NAME}\" is not a branch name."
  fi
  if ! [[ "${TIMEOUT_MINUTES}" =~ ^[0-9]+$ ]] || [ "${TIMEOUT_MINUTES}" -lt 1 ]; then
    fail 2 "timeout-minutes \"${TIMEOUT_MINUTES}\" is not a whole number of minutes."
  fi
  # A pull request's base branch means nothing for a push.
  TO_BRANCH=""
elif [ -n "${REVIEW_TIMEOUT_MINUTES:-}" ]; then
  if ! [[ "${REVIEW_TIMEOUT_MINUTES}" =~ ^[0-9]+$ ]] || [ "${REVIEW_TIMEOUT_MINUTES}" -lt 1 ]; then
    fail 2 "review-timeout-minutes \"${REVIEW_TIMEOUT_MINUTES}\" is not a whole number of minutes."
  fi
fi

# A dispatched `init` has no base branch or pull request.
if [ -n "${INIT}" ]; then
  TO_BRANCH=""
  HEAD_REF=""
fi

if [ -n "${TO_BRANCH}" ]; then
  if [[ "${TO_BRANCH}" == -* ]]; then
    fail 2 "to-branch \"${TO_BRANCH}\" is not a branch name."
  fi
  if [ -z "${CM_ACTION_DRY_RUN:-}" ]; then
    # A checkout can be shallow or hold only the pull request, so the base
    # branch is fetched first. `review` needs `origin/<to-branch>` to diff
    # against.
    if ! git fetch --no-tags origin "+refs/heads/${TO_BRANCH}:refs/remotes/origin/${TO_BRANCH}"; then
      fail 3 "Could not fetch the base branch ${TO_BRANCH} from origin."
    fi
  fi
fi

ARGS=(review --remote --output=github)
if [ -n "${SERVERLESS}" ]; then
  # A local review on the runner. The codegraph index is not built here.
  ARGS=(review --output=github --disable-codegraph "--ai=${PROVIDER}"
    "--low-model=${LOW_MODEL_INPUT}" "--high-model=${HIGH_MODEL_INPUT}")
fi
if [ -n "${INIT}" ]; then
  ARGS=(init "${THIS_REPOSITORY}" --auth=pat "--ai=${PROVIDER}"
    "--low-model=${LOW_MODEL_INPUT}" "--high-model=${HIGH_MODEL_INPUT}")
fi
if [ -n "${PUSH_MODE}" ]; then
  ARGS+=("--range=${PUSH_BEFORE}..${PUSH_AFTER}" "--branch=${REF_NAME}" "--timeout-minutes=${TIMEOUT_MINUTES}")
elif [ -z "${SERVERLESS}" ] && [ -n "${REVIEW_TIMEOUT_MINUTES:-}" ]; then
  ARGS+=("--timeout-minutes=${REVIEW_TIMEOUT_MINUTES}")
fi
if [ -n "${TO_BRANCH}" ]; then
  ARGS+=("--to-branch=${TO_BRANCH}")
fi
if [ -n "${HEAD_REF}" ]; then
  ARGS+=("--branch=${HEAD_REF}")
fi
if [ -z "${SERVERLESS}" ] && [ -n "${REMOTE_BYOK}" ]; then
  ARGS+=(--remote-byok)
fi

# Install the reviewer OUTSIDE the checkout. The pull request controls every
# file in the workspace, so running `npx`/`npm` there let a committed `.npmrc`
# redirect the registry, an install script run with the secrets in scope, or a
# committed `node_modules` be picked up in place of the real package.
CM_RUN_DIR="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/co-maintainer-run"
CM_ENTRY="${CM_RUN_DIR}/node_modules/co-maintainer/dist/main.js"

if [ -n "${CM_ACTION_DRY_RUN:-}" ]; then
  echo "install ${PACKAGE} into ${CM_RUN_DIR}"
  echo "run node ${CM_ENTRY} ${ARGS[*]}"
  exit 0
fi

# The host and the keys go by environment, so they never show in the process
# list. They are already masked in the log above.
if [ -z "${SERVERLESS}" ]; then
  export CM_REMOTE_HOST="${REMOTE_HOST}"
  export CM_REMOTE_TOKEN="${REMOTE_TOKEN}"
  if [ -n "${REMOTE_BYOK}" ]; then
    export CM_REMOTE_BYOK="${REMOTE_BYOK}"
  fi
fi

# Install into a throwaway dir with a neutral npm config and no lifecycle
# scripts, then run the installed entry point with `node` directly (no npx, no
# `.cmd` shim). The pull request's files are only ever read as review data.
rm -rf "${CM_RUN_DIR}"
mkdir -p "${CM_RUN_DIR}"
: > "${CM_RUN_DIR}/.npmrc"
if ! ( cd "${CM_RUN_DIR}" \
  && npm install --prefix "${CM_RUN_DIR}" --no-save --no-audit --no-fund \
       --ignore-scripts --userconfig "${CM_RUN_DIR}/.npmrc" "${PACKAGE}" ); then
  fail 4 "Could not install ${PACKAGE}."
fi
if [ -z "${SERVERLESS}" ]; then
  node "${CM_ENTRY}" "${ARGS[@]}"
  exit
fi

# Serverless mode starts from an empty config and repos directory, so nothing
# a self-hosted runner has saved, a license included, takes part.
STATE_DIR="${CM_RUN_DIR}/state"
mkdir -p "${STATE_DIR}"
export CM_SERVERLESS=1 CM_MCP_DISABLED=1
export CM_CONFIG_PATH="${STATE_DIR}/config.json" CM_REPOS_DIR="${STATE_DIR}/repos"
export XDG_CONFIG_HOME="${STATE_DIR}" XDG_CACHE_HOME="${STATE_DIR}/cache"
export APPDATA="${STATE_DIR}" LOCALAPPDATA="${STATE_DIR}/cache"
export CO_MAINTAINER_TOKEN="${MODEL_KEY}"
unset CM_GITHUB_API_URL
if [ -n "${FORK_REVIEW}" ]; then
  export GITHUB_TOKEN="${FORK_TOKEN:-}"
  export CM_FORK_ARTIFACT="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/co-maintainer-fork-in"
fi
if [ -n "${BASE_URL}" ]; then
  node "${CM_ENTRY}" set "--ai-base-url=${BASE_URL}" >/dev/null
fi

if [ -n "${INIT}" ]; then
  # No time limit of its own: the job's `timeout-minutes` bounds it.
  export GITHUB_TOKEN="${GITHUB_TOKEN_INPUT}"
  node "${CM_ENTRY}" "${ARGS[@]}"
  exit
fi
export CM_PR_NUMBER="${PR_NUMBER}"

# The limit is kept by node, not by `timeout`, which a macOS runner lacks.
LIMIT_MS=$((10#${REVIEW_TIMEOUT_MINUTES:-0} * ${CM_ACTION_MINUTE_MS:-60000}))
code=0
node -e '
  const [ms, ...args] = process.argv.slice(1);
  const run = require("node:child_process").spawnSync(process.execPath, args, {
    stdio: "inherit",
    timeout: Number(ms),
    killSignal: "SIGKILL",
  });
  process.exit(run.error?.code === "ETIMEDOUT" ? 124 : (run.status ?? 1));
' -- "${LIMIT_MS}" "${CM_ENTRY}" "${ARGS[@]}" || code=$?
if [ "${code}" -eq 124 ]; then
  fail 3 "The review did not finish in ${REVIEW_TIMEOUT_MINUTES} minutes."
fi
exit "${code}"
