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

function viewFor(state: LicenseState | undefined): LicenseView {
  const none = (): LicenseView => ({
    tone: "neutral",
    label: "Free",
    headline: "Free edition",
    body: "This server runs the free edition. Every review works as usual. A license file for an enterprise installation can be loaded below.",
    notes: [],
  });
  if (!state || state.status === "none") return none();
  const notes = state.notes.map(noteText);
  const end = state.expiresAt;
  const effective = state.effectiveAt;
  const endText = end === undefined ? "" : dateText(end);
  const past = state.daysPastEnd ?? 0;
  const who = state.customer ? ` for ${state.customer}` : "";
  const days = (n: number) => `${n} day${n === 1 ? "" : "s"}`;
  switch (state.status) {
    case "invalid": {
      const why =
        REASONS[state.invalidReason ?? ""] ?? "it could not be verified";
      return {
        tone: "amber",
        label: "Not usable",
        headline: "The license file cannot be used",
        body: `The file was not accepted because ${why}. Enterprise modules are off. Reviews keep running. Load a new file below, or write to ${CONTACT_EMAIL}.`,
        banner: {
          tone: "amber",
          text: `The license file cannot be used, so enterprise modules are off. Reviews are not affected. Details are under Settings, License.`,
        },
        notes,
      };
    }
    case "pending":
      return {
        tone: "sky",
        label: "Not started",
        headline: "The license starts later",
        body: `This license${who} is valid but starts after today. Enterprise modules stay off until it starts. Reviews are not affected.`,
        notes,
      };
    case "active": {
      const left =
        end === undefined ? undefined : Math.ceil((end - effective) / DAY);
      const staging = state.kind === "staging";
      const trial = state.kind === "trial";
      const kind = staging ? "Staging" : trial ? "Trial" : "Enterprise";
      let banner: LicenseBanner | undefined;
      if (staging) {
        banner = {
          tone: "sky",
          text: "Staging license. Reviews are made and shown here, but nothing is written to GitHub.",
        };
      } else if (left !== undefined && left <= 30) {
        const soon = left <= 7;
        banner = {
          tone: soon ? "amber" : "sky",
          text: `Your ${trial ? "trial" : "license"} ends in ${days(Math.max(left, 0))}, on ${endText}. Write to ${CONTACT_EMAIL} to ${trial ? "talk about what comes next" : "renew"}.`,
        };
      }
      return {
        tone: "emerald",
        label: kind,
        headline: `${kind} license${who}`,
        body:
          `Valid until ${endText}.` +
          (state.seats !== undefined ? ` Seats: ${state.seats}.` : "") +
          (staging
            ? " Reviews are made and shown here, but nothing is written to GitHub."
            : ""),
        banner,
        notes,
      };
    }
    case "expired-grace":
      return {
        tone: "amber",
        label: "Ended",
        headline: "The license ended recently",
        body: `The license${who} ended on ${endText}. Everything stays on while we sort out the renewal.`,
        notes,
      };
    case "expired-warn":
      return {
        tone: "amber",
        label: "Ended",
        headline: "The license ended",
        body: `The license${who} ended ${days(past)} ago, on ${endText}. Enterprise modules are still on. Please write to ${CONTACT_EMAIL} to renew.`,
        banner: {
          tone: "amber",
          text: `The license ended ${days(past)} ago. Enterprise modules are still on. Please write to ${CONTACT_EMAIL} to renew.`,
        },
        notes,
      };
    case "extension": {
      const left = Math.max(30 - past, 0);
      return {
        tone: "red",
        label: "Ended",
        headline: "The license ended and needs attention",
        body: `The license${who} ended ${days(past)} ago, on ${endText}. Enterprise modules stay on for ${days(left)} more. If something is in the way, ask for more time with the link in your payment email, or write to ${CONTACT_EMAIL}. We will find a way together.`,
        banner: {
          tone: "red",
          text: `The license ended ${days(past)} ago. Enterprise modules turn off in ${days(left)}. Ask for more time with the link in your payment email, or write to ${CONTACT_EMAIL}.`,
        },
        notes,
      };
    }
    case "free": {
      const trial = state.kind === "trial";
      return {
        tone: "amber",
        label: "Free",
        headline: "Back on the free edition",
        body: trial
          ? `The trial ended on ${endText}, so enterprise modules are off. Reviews and your data are untouched. Please write to ${CONTACT_EMAIL} to talk about what comes next.`
          : `The license${who} ended on ${endText} and enterprise modules are off. Reviews and your data are untouched. Please get in touch at ${CONTACT_EMAIL}, and we will sort this out together.`,
        banner: {
          tone: "amber",
          text: `Enterprise modules are off because the license ended. Reviews are not affected. Please write to ${CONTACT_EMAIL}.`,
        },
        notes,
      };
    }
    default:
      return none();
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
