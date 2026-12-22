/**
 * Time zones by IANA name, resolved through `Intl`, which is also how
 * ts-caldav and `recurrence.ts` read a TZID that has no VTIMEZONE.
 */

const zoneFormatters = new Map<string, Intl.DateTimeFormat | undefined>();

/** A formatter for the wall clock in `tzid`, or undefined for an unknown zone. */
export function formatterFor(tzid: string): Intl.DateTimeFormat | undefined {
	if (!zoneFormatters.has(tzid)) {
		let formatter: Intl.DateTimeFormat | undefined;
		try {
			formatter = new Intl.DateTimeFormat("en-US", {
				day: "numeric",
				hour: "numeric",
				hourCycle: "h23",
				minute: "numeric",
				month: "numeric",
				second: "numeric",
				timeZone: tzid,
				year: "numeric",
			});
		} catch {
			formatter = undefined;
		}
		zoneFormatters.set(tzid, formatter);
	}
	return zoneFormatters.get(tzid);
}

/** The wall clock of `instant` in the formatter's zone, read as UTC. */
export function wallClockMs(
	formatter: Intl.DateTimeFormat,
	instant: Date
): number {
	const parts = formatter.formatToParts(instant);
	const part = (type: Intl.DateTimeFormatPartTypes) =>
		Number(parts.find((p) => p.type === type)?.value);
	return Date.UTC(
		part("year"),
		part("month") - 1,
		part("day"),
		part("hour"),
		part("minute"),
		part("second")
	);
}

/** The zone's offset from UTC at `instant`, in minutes (east positive). */
export function offsetMinutes(
	formatter: Intl.DateTimeFormat,
	instant: Date
): number {
	const whole = Math.floor(instant.getTime() / 1000) * 1000;
	return Math.round((wallClockMs(formatter, new Date(whole)) - whole) / 60_000);
}

/** An offset in minutes as ±hh:mm, the way `start` and `end` carry it. */
export function formatOffset(minutes: number, separator = ":"): string {
	const sign = minutes < 0 ? "-" : "+";
	const abs = Math.abs(minutes);
	const hours = String(Math.floor(abs / 60)).padStart(2, "0");
	return `${sign}${hours}${separator}${String(abs % 60).padStart(2, "0")}`;
}

const UTC_NAMES = new Set([
	"etc/gmt",
	"etc/greenwich",
	"etc/uct",
	"etc/universal",
	"etc/utc",
	"etc/zulu",
	"gmt",
	"greenwich",
	"uct",
	"universal",
	"utc",
	"zulu",
]);

/** True for the names of UTC itself, where a time is written with `Z`. */
export function isUtcName(tzid: string): boolean {
	return UTC_NAMES.has(tzid.toLowerCase());
}

/** The zone this server process runs in (`TZ`), read on every call. */
export function processTimeZone(): string {
	return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** The wall clock of `instant` read as UTC, in the zone or (undefined) UTC. */
export function wallClockIn(
	formatter: Intl.DateTimeFormat | undefined,
	instant: Date
): number {
	return formatter ? wallClockMs(formatter, instant) : instant.getTime();
}

/** The instant the zone's (or, undefined, UTC's) wall clock reads `wall`. */
export function instantOfWallClock(
	formatter: Intl.DateTimeFormat | undefined,
	wall: number
): Date {
	if (!formatter) {
		return new Date(wall);
	}
	let instant = wall - (wallClockMs(formatter, new Date(wall)) - wall);
	instant -= wallClockMs(formatter, new Date(instant)) - wall;
	return new Date(instant);
}
