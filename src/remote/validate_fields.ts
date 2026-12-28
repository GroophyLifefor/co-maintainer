/** The field checks a submit and its companions share. They are apart from
 * validate.ts so companions.ts can use them without an import cycle. */
import { rejectEscapingPath } from "../pr/codegraph_tool_args.ts";
import type { RevisionFileStatus } from "../review/revision.ts";

const REVISION_STATUSES = new Set<RevisionFileStatus>([
  "added",
  "modified",
  "removed",
  "renamed",
]);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function bad(field: string, reason: string): string {
  return `${field}: ${reason}`;
}

export function validateBranch(name: string, value: string): string | null {
  if (!value) return bad(name, "must not be empty");
  if (value.length > 255) return bad(name, "too long");
  if (/[\0\r\n]/.test(value)) return bad(name, "invalid characters");
  return null;
}

export function validateRemotePath(field: string, path: string): string | null {
  if (!path) return bad(field, "must not be empty");
  if (path.includes("\\")) return bad(field, "must use forward slashes");
  if (/[\0]/.test(path)) return bad(field, "invalid characters");
  const norm = path.replace(/\\/g, "/");
  if (
    norm.startsWith("/") ||
    norm.startsWith("//") ||
    /^[A-Za-z]:\//.test(norm) ||
    /^[A-Za-z]:$/.test(norm) ||
    norm.split("/").includes("..")
  ) {
    return bad(field, "must stay inside the repository");
  }
  const escape = rejectEscapingPath(path);
  if (escape) return bad(field, escape.replace(/^Tool error: /, ""));
  return null;
}

export function validateRevisionFile(
  file: unknown,
  index: number,
  paths: Set<string>,
): string | null {
  if (!isRecord(file)) {
    return bad(`revision.files[${index}]`, "must be an object");
  }
  const path = file.path;
  if (typeof path !== "string") {
    return bad(`revision.files[${index}].path`, "must be a string");
  }
  const pathErr = validateRemotePath(`revision.files[${index}].path`, path);
  if (pathErr) return pathErr;
  if (paths.has(path)) {
    return bad(`revision.files[${index}].path`, "duplicate path");
  }
  paths.add(path);

  const status = file.status;
  if (
    typeof status !== "string" ||
    !REVISION_STATUSES.has(status as RevisionFileStatus)
  ) {
    return bad(`revision.files[${index}].status`, "invalid status");
  }

  const previousPath = file.previousPath;
  if (previousPath !== null && previousPath !== undefined) {
    if (typeof previousPath !== "string") {
      return bad(
        `revision.files[${index}].previousPath`,
        "must be a string or null",
      );
    }
    const prevErr = validateRemotePath(
      `revision.files[${index}].previousPath`,
      previousPath,
    );
    if (prevErr) return prevErr;
  }
  if (status === "renamed") {
    if (typeof previousPath !== "string" || !previousPath) {
      return bad(
        `revision.files[${index}].previousPath`,
        "required for renamed",
      );
    }
  }

  const binary = file.binary;
  if (typeof binary !== "boolean") {
    return bad(`revision.files[${index}].binary`, "must be a boolean");
  }
  const patch = file.patch;
  if (typeof patch !== "string") {
    return bad(`revision.files[${index}].patch`, "must be a string");
  }
  if (binary && patch.length > 0) {
    return bad(
      `revision.files[${index}].patch`,
      "must be empty for binary files",
    );
  }

  for (const key of ["additions", "deletions"] as const) {
    const n = file[key];
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0) {
      return bad(
        `revision.files[${index}].${key}`,
        "must be a non-negative integer",
      );
    }
  }
  return null;
}
