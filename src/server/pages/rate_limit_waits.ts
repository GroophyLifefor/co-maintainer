import { escapeHtml, text, when } from "./layout.ts";
import { icon } from "./ui.ts";
import { dsCard, dsTable } from "./ds.ts";
import type {
  RateLimitWait,
  RateLimitWaitSummary,
} from "../../services/rate_limit.ts";

const SERVICE_LABEL: Record<string, string> = {
  openrouter: "OpenRouter",
  github: "GitHub",
};

export function rateLimitServiceLabel(service: string): string {
  return SERVICE_LABEL[service] ?? service;
}

function secondsLabel(seconds: number): string {
  return `${seconds} s`;
}

function joinList(parts: string[]): string {
  if (parts.length <= 1) return parts[0] ?? "";
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
  return `${parts.slice(0, -1).join(", ")}, and ${parts[parts.length - 1]}`;
}

type WaitGroup = {
  service: string;
  waits: RateLimitWait[];
  durations: number[];
};

function groupWaits(waits: RateLimitWait[]): WaitGroup[] {
  const byService = new Map<string, RateLimitWait[]>();
  for (const wait of waits) {
    const list = byService.get(wait.service) ?? [];
    list.push(wait);
    byService.set(wait.service, list);
  }
  return [...byService.entries()].map(([service, list]) => ({
    service,
    waits: list,
    durations: [...new Set(list.map((wait) => wait.seconds))].sort(
      (a, b) => a - b,
    ),
  }));
}

function groupSentence(group: WaitGroup): string {
  const label = rateLimitServiceLabel(group.service);
  const count = group.waits.length;
  const times = count === 1 ? "once" : count === 2 ? "twice" : `${count} times`;
  if (group.durations.length === 1) {
    const each = count === 1 ? "" : " each time";
    return `${label} asked to slow down ${times}, waited ${secondsLabel(group.durations[0]!)}${each}`;
  }
  return `${label} asked to slow down ${times}, waited ${joinList(group.durations.map(secondsLabel))}`;
}

export function rateLimitWaitSummaryLine(
  summary: RateLimitWaitSummary,
): string {
  const waits = `${summary.count} wait${summary.count === 1 ? "" : "s"}`;
  return `${waits}, ${summary.totalSeconds} s total`;
}

export function rateLimitWaitNotice(
  waits: RateLimitWait[],
  summary: RateLimitWaitSummary,
  title: string,
): string {
  if (waits.length === 0) return "";
  const sentences = groupWaits(waits).map(groupSentence).join(" ");
  return `<div class="notice warn" role="status" data-rate-limit-waits>${icon(
    "triangle-alert",
  )}<div class="txt"><b>${text(title)}</b><p>${escapeHtml(sentences)}</p><p class="hint">${text(
    rateLimitWaitSummaryLine(summary),
  )}</p></div></div>`;
}

export function rateLimitWaitDetails(waits: RateLimitWait[]): string {
  if (waits.length === 0) return "";
  return dsCard({
    title: "Waits in this job",
    flush: true,
    body: dsTable({
      columns: [
        { label: "Service" },
        { label: "Stage" },
        { label: "Reason" },
        { label: "Waited", right: true },
        { label: "When" },
      ],
      rows: waits.map((wait) => ({
        cells: [
          text(rateLimitServiceLabel(wait.service)),
          text(wait.stage),
          text(wait.reason),
          text(secondsLabel(wait.seconds)),
          `<span class="nowrap muted">${when(wait.at)}</span>`,
        ],
      })),
    }),
  });
}
