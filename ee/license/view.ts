/** What the admin sees for each license state: the page's words and the
 * banner. Pure, so every state and every boundary day is tested with a made-up
 * state. No state says reviews stop, because they never do. */
import { eeNoteText } from "./ee_check.ts";
import type { EeNote } from "./manifest.ts";
import type { LicenseNote, LicenseState } from "./state.ts";

const DAY = 86_400_000;
/** Where an admin is pointed when something needs a person. */
export const CONTACT_EMAIL = "cos@co-maintainer.com";

export type Tone = "emerald" | "amber" | "red" | "sky" | "neutral";

export type LicenseBanner = { tone: Tone; text: string };

export type LicenseView = {
  tone: Tone;
  /** Short name of the state for the page's badge. */
  label: string;
  headline: string;
  body: string;
  /** Shown on every page of the dashboard, or nothing. */
  banner?: LicenseBanner;
  /** Extra lines under the body: binding, clock, unreadable file. */
  notes: string[];
};

const REASONS: Record<string, string> = {
  malformed: "it is not a license file",
  unknown_version: "it was made for a newer version, please upgrade",
  unknown_key: "it was signed with a key this version does not know",
  bad_signature: "its signature does not match",
  bad_payload: "its contents are not complete",
};

export function dateText(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function noteText(note: LicenseNote): string {
  switch (note) {
    case "install_mismatch":
      return "This license was issued for another installation. Everything it lists stays on, and a license for this installation can be loaded below.";
    case "clock_went_back":
      return "The server clock went back. License time keeps its latest value, so the end date does not move back with it.";
    case "invalid_file":
      return "The license file can no longer be read. The last state that read well is shown.";
  }
}

function noneView(): LicenseView {
  return {
    tone: "neutral",
    label: "Free",
    headline: "FOSS",
    body: "This server runs FOSS. Every review works as usual. A license file for an enterprise installation can be loaded below.",
    notes: [],
  };
}

function endText(state: LicenseState): string {
  return state.expiresAt === undefined ? "" : dateText(state.expiresAt);
}

function forCustomer(state: LicenseState): string {
  return state.customer ? ` for ${state.customer}` : "";
}

function days(n: number): string {
  return `${n} day${n === 1 ? "" : "s"}`;
}

function invalidView(state: LicenseState): LicenseView {
  const why = REASONS[state.invalidReason ?? ""] ?? "it could not be verified";
  return {
    tone: "amber",
    label: "Not usable",
    headline: "The license file cannot be used",
    body: `The file was not accepted because ${why}. Enterprise modules are off. Reviews keep running. Load a new file below, or write to ${CONTACT_EMAIL}.`,
    banner: {
      tone: "amber",
      text: `The license file cannot be used, so enterprise modules are off. Reviews are not affected. Details are under Settings, License.`,
    },
    notes: state.notes.map(noteText),
  };
}

function pendingView(state: LicenseState): LicenseView {
  return {
    tone: "sky",
    label: "Not started",
    headline: "The license starts later",
    body: `This license${forCustomer(state)} is valid but starts after today. Enterprise modules stay off until it starts. Reviews are not affected.`,
    notes: state.notes.map(noteText),
  };
}

/** The banner of a running license: always for staging, else only in the last
 * 30 days. */
function activeBanner(state: LicenseState): LicenseBanner | undefined {
  if (state.kind === "staging") {
    return {
      tone: "sky",
      text: "Staging license. Reviews are made and shown here, but nothing is written to GitHub.",
    };
  }
  const end = state.expiresAt;
  if (end === undefined) return undefined;
  const left = Math.ceil((end - state.effectiveAt) / DAY);
  if (left > 30) return undefined;
  const trial = state.kind === "trial";
  return {
    tone: left <= 7 ? "amber" : "sky",
    text: `Your ${trial ? "trial" : "license"} ends in ${days(Math.max(left, 0))}, on ${endText(state)}. Write to ${CONTACT_EMAIL} to ${trial ? "talk about what comes next" : "renew"}.`,
  };
}

function activeView(state: LicenseState): LicenseView {
  const staging = state.kind === "staging";
  const trial = state.kind === "trial";
  const kind = staging ? "Staging" : trial ? "Trial" : "Enterprise";
  return {
    tone: "emerald",
    label: kind,
    headline: `${kind} license${forCustomer(state)}`,
    body:
      `Valid until ${endText(state)}.` +
      (state.seats !== undefined ? ` Seats: ${state.seats}.` : "") +
      (staging
        ? " Reviews are made and shown here, but nothing is written to GitHub."
        : ""),
    banner: activeBanner(state),
    notes: state.notes.map(noteText),
  };
}

function graceView(state: LicenseState): LicenseView {
  return {
    tone: "amber",
    label: "Ended",
    headline: "The license ended recently",
    body: `The license${forCustomer(state)} ended on ${endText(state)}. Everything stays on while we sort out the renewal.`,
    notes: state.notes.map(noteText),
  };
}

function warnView(state: LicenseState): LicenseView {
  const past = state.daysPastEnd ?? 0;
  return {
    tone: "amber",
    label: "Ended",
    headline: "The license ended",
    body: `The license${forCustomer(state)} ended ${days(past)} ago, on ${endText(state)}. Enterprise modules are still on. Please write to ${CONTACT_EMAIL} to renew.`,
    banner: {
      tone: "amber",
      text: `The license ended ${days(past)} ago. Enterprise modules are still on. Please write to ${CONTACT_EMAIL} to renew.`,
    },
    notes: state.notes.map(noteText),
  };
}

function extensionView(state: LicenseState): LicenseView {
  const past = state.daysPastEnd ?? 0;
  const left = Math.max(30 - past, 0);
  return {
    tone: "red",
    label: "Ended",
    headline: "The license ended and needs attention",
    body: `The license${forCustomer(state)} ended ${days(past)} ago, on ${endText(state)}. Enterprise modules stay on for ${days(left)} more. If something is in the way, ask for more time with the link in your payment email, or write to ${CONTACT_EMAIL}. We will find a way together.`,
    banner: {
      tone: "red",
      text: `The license ended ${days(past)} ago. Enterprise modules turn off in ${days(left)}. Ask for more time with the link in your payment email, or write to ${CONTACT_EMAIL}.`,
    },
    notes: state.notes.map(noteText),
  };
}

function freeView(state: LicenseState): LicenseView {
  return {
    tone: "amber",
    label: "Free",
    headline: "Back on FOSS",
    body:
      state.kind === "trial"
        ? `The trial ended on ${endText(state)}, so enterprise modules are off. Reviews and your data are untouched. Please write to ${CONTACT_EMAIL} to talk about what comes next.`
        : `The license${forCustomer(state)} ended on ${endText(state)} and enterprise modules are off. Reviews and your data are untouched. Please get in touch at ${CONTACT_EMAIL}, and we will sort this out together.`,
    banner: {
      tone: "amber",
      text: `Enterprise modules are off because the license ended. Reviews are not affected. Please write to ${CONTACT_EMAIL}.`,
    },
    notes: state.notes.map(noteText),
  };
}

function viewFor(state: LicenseState | undefined): LicenseView {
  if (!state) return noneView();
  switch (state.status) {
    case "invalid":
      return invalidView(state);
    case "pending":
      return pendingView(state);
    case "active":
      return activeView(state);
    case "expired-grace":
      return graceView(state);
    case "expired-warn":
      return warnView(state);
    case "extension":
      return extensionView(state);
    case "free":
      return freeView(state);
    default:
      return noneView();
  }
}

const STAGING_TEXT =
  "Staging license. Reviews are made and shown here, but nothing is written to GitHub.";

/** The view for a state. A staging license says in every state that nothing
 * is written to GitHub, also after it ended. */
export function licenseView(
  state: LicenseState | undefined,
  ee?: EeNote,
): LicenseView {
  let view = viewFor(state);
  if (
    state?.kind === "staging" &&
    state.status !== "none" &&
    state.status !== "active"
  ) {
    const banner: LicenseBanner = view.banner
      ? { ...view.banner, text: `${view.banner.text} ${STAGING_TEXT}` }
      : { tone: "sky", text: STAGING_TEXT };
    view = { ...view, banner, notes: [...view.notes, STAGING_TEXT] };
  }
  if (ee && view.label !== "Free") view.notes.push(eeNoteText(ee));
  return view;
}
