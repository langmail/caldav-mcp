import { z } from "zod";
import {
	formatOffset,
	formatterFor,
	isUtcName,
	offsetMinutes,
	processTimeZone,
	wallClockMs,
} from "./time-zone.js";

// Which time zone a timed event is stored in (issue #342). A series anchored
// to a UTC instant moves by an hour in local time when daylight saving time
// changes, so `start` is written as wall-clock time in a zone whenever one is
// known. The offset in `start` alone cannot say which zone it belongs to.

const ZONE_EXAMPLE = "Europe/Berlin";
const OFFSET = /(?<sign>[+-])(?<hours>\d{2}):(?<minutes>\d{2})$/u;

export const timeZoneDescription = (whatItDoes: string) =>
	`The user's time zone as an IANA name, e.g. ${ZONE_EXAMPLE} or America/New_York. ${whatItDoes} Pass it whenever the user's zone is known, above all for a repeating event: without one, a series is stored in UTC and moves by an hour in local time when daylight saving time changes. Ignored for whole-day events.`;

export const timeZoneSchema = z.string().min(1);

/** The offset written in an ISO 8601 datetime, in minutes. */
function writtenOffset(value: string): number {
	const match = OFFSET.exec(value);
	if (!match?.groups) {
		return 0;
	}
	const { sign, hours, minutes } = match.groups;
	const total = Number(hours) * 60 + Number(minutes);
	return sign === "-" ? -total : total;
}

/** The canonical name of a zone `Intl` knows, or an error naming a valid one. */
function knownZone(name: string): Intl.DateTimeFormat {
	const formatter = formatterFor(name);
	if (!formatter) {
		throw new Error(
			`Unknown time zone "${name}". Nothing was saved. Pass an IANA time zone name, such as ${ZONE_EXAMPLE}.`
		);
	}
	return formatter;
}

/** Whether `start` carries the offset the zone has at its instant. */
function matches(formatter: Intl.DateTimeFormat, start: string): boolean {
	return offsetMinutes(formatter, new Date(start)) === writtenOffset(start);
}

interface ZoneChoice {
	/** The caller's `timeZone`, if any. */
	explicit?: string | undefined;
	/** A new `start` as the caller wrote it, if any. */
	start?: string | undefined;
	/** The zone the stored event already has (update only). */
	stored?: string | undefined;
}

/**
 * The zone to write a timed event's times in, or undefined for UTC: the
 * caller's `timeZone`, else the stored zone, else this process's zone when a
 * new `start` is given and its offset there is the one `start` carries.
 * Throws for an unknown zone, and for an explicit zone whose offset at the new
 * `start` is not the one `start` carries, before anything is written.
 */
export function chooseTimeZone({
	explicit,
	start: written,
	stored,
}: ZoneChoice): string | undefined {
	// A plain date is refused later, with its own message.
	const start = written?.includes("T") ? written : undefined;
	if (explicit !== undefined) {
		const formatter = knownZone(explicit);
		const zone = formatter.resolvedOptions().timeZone;
		if (start !== undefined && !matches(formatter, start)) {
			const offset = formatOffset(offsetMinutes(formatter, new Date(start)));
			const day = new Date(wallClockMs(formatter, new Date(start)))
				.toISOString()
				.slice(0, 10);
			throw new Error(
				`${zone} is at ${offset} on ${day}, but start has ${formatOffset(writtenOffset(start))}. Write start with that zone's offset (e.g. ${start.slice(0, 19)}${offset} for ${start.slice(11, 16)} there), or pass the zone the offset belongs to. Nothing was saved.`
			);
		}
		return isUtcName(zone) ? undefined : zone;
	}
	if (stored !== undefined) {
		return stored;
	}
	if (start === undefined) {
		return undefined;
	}
	const process = processTimeZone();
	const formatter = formatterFor(process);
	return formatter && !isUtcName(process) && matches(formatter, start)
		? process
		: undefined;
}

/** The tool result's note on a repeating event that is stored in UTC. */
export function utcSeriesNote(uid: string): string {
	return `This repeating event is stored in UTC, with no time zone: its local time moves by an hour when daylight saving time changes. To keep it at the same local time all year, call update_event with uid ${uid} and timeZone set to the user's IANA time zone (e.g. ${ZONE_EXAMPLE}).`;
}
