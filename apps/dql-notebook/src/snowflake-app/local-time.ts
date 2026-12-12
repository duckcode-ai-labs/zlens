/**
 * Times on the app's screens, in the reader's own time as the rest of the app shows them. Saved queries and Use in
 * your agents once said "11 Dec 2026, 11:58 UTC" while every other screen used the reader's clock. A line ZLens writes
 * into Snowflake for every reader (a verified query's Certified line) keeps the server's day; that is not a screen.
 */
const moment = (iso: string | null | undefined): Date | null => {
  if (!iso) return null;
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? null : at;
};

/** "14 Dec 2026" on the reader's clock; null when it is not a time. */
export function localDay(iso: string | null | undefined): string | null {
  const at = moment(iso);
  return at ? new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }).format(at) : null;
}

/** "14 Dec 2026, 06:00" on the reader's clock (with seconds when asked: "14 Dec 2026, 06:00:40"); null when it is not a time. */
export function localDayTime(iso: string | null | undefined, options: { seconds?: boolean } = {}): string | null {
  const at = moment(iso);
  return at
    ? new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', ...(options.seconds ? { second: '2-digit' } : {}), hour12: false }).format(at)
    : null;
}
