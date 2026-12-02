export const currencies = { USD: 2, EUR: 2, GBP: 2, CAD: 2, AUD: 2, INR: 2, JPY: 0, KWD: 3 } as const;
export type Currency = keyof typeof currencies;

export function decimal(minor: string, currency: Currency) {
  const digits = currencies[currency];
  const full = minor.padStart(digits + 1, "0");
  return digits ? full.slice(0, -digits) + "." + full.slice(-digits) : full;
}

export function money(minor: string, currency: Currency) {
  const [whole, fraction] = decimal(minor, currency).split(".");
  const grouped = new Intl.NumberFormat("en-US").format(BigInt(whole));
  return currency + " " + grouped + (fraction ? "." + fraction : "");
}

export function toMinor(amount: string, currency: Currency) {
  const exponent = currencies[currency];
  const match = /^(0|[1-9]\d{0,9})(?:\.(\d{1,3}))?$/.exec(amount);
  if (!match || (match[2]?.length ?? 0) > exponent) throw new Error("Enter a valid unit price for " + currency + ".");
  return BigInt(match[1]) * 10n ** BigInt(exponent) + BigInt((match[2] ?? "").padEnd(exponent, "0") || "0");
}

export function reference(number: number | null) {
  return number === null ? "Unissued draft" : "INV-" + String(number).padStart(5, "0");
}

export function dateLabel(date: string) {
  return new Intl.DateTimeFormat("en", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" }).format(new Date(date));
}
