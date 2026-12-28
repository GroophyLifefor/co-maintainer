const SHA = /^[0-9a-f]{40}$/;
const ZERO = /^0{40}$/;

export function isSha(value: unknown): value is string {
  return typeof value === "string" && SHA.test(value);
}

export function isZeroSha(value: string): boolean {
  return ZERO.test(value);
}
