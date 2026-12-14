import ICAL from "ical.js";
import type { Alarm, Event } from "ts-caldav";
import { readScheduling } from "./calendar-address.js";
import { normalizeUntil } from "./recurrence.js";
import { wholeDaySpan } from "./whole-day-date.js";

// A change to a recurring series by its UID reaches the master component
// through ts-caldav's `updateEvent`, which amends only the one VEVENT whose
// RECURRENCE-ID matches the item it is given. Overrides (VEVENTs with a
// RECURRENCE-ID) that showed the master's old value would keep showing it, so
// this module copies each changed field onto those overrides in the resource's
// ICS before the master is written, keeping the update one PUT (issue #229).
// The attendee list is the exception: it replaces the list of every override,
// also one with its own, so "remove everyone" removes everyone (issue #314).

/** The fields an `update_event` call changes on the master. */
export interface SeriesChange {
	alarms?: Alarm[] | undefined;
	/**
	 * New values of the changed custom properties (`organizer`, `attendee`,
	 * `transp`), by lower-case name; undefined removes the property.
	 */
	customFields?: Record<string, string | string[] | undefined>;
	description?: string | undefined;
	location?: string | undefined;
	/**
	 * The series' ORGANIZER after the call, given to an override that ends up
	 * with attendees but has no organizer of its own.
	 */
	seriesOrganizer?: string | string[] | undefined;
	summary?: string | undefined;
}

/** What `inheritToOverrides` did to the stored resource. */
export interface SeriesUpdate {
	/**
	 * One line per override that had its own attendee list and lost or gained
	 * someone, in order of start: `<start as list_events shows it>: removed …;
	 * added …`.
	 */
	attendeeChanges: string[];
	/** The resource to write, or undefined when no override changed. */
	ics: string | undefined;
}

type TextField = "description" | "location" | "summary";
const TEXT_FIELDS: TextField[] = ["summary", "description", "location"];

const isEmpty = (value: unknown) =>
	value === undefined ||
	value === null ||
	(Array.isArray(value) && value.length === 0);

// The comparison ts-caldav's `amend` uses: empty values are equal, dates by
// time, arrays and objects by their members.
function same(a: unknown, b: unknown): boolean {
	if (isEmpty(a) && isEmpty(b)) {
		return true;
	}
	if (a instanceof Date && b instanceof Date) {
		return a.getTime() === b.getTime();
	}
	if (Array.isArray(a) && Array.isArray(b)) {
		return a.length === b.length && a.every((value, i) => same(value, b[i]));
	}
	if (a && b && typeof a === "object" && typeof b === "object") {
		const left = a as Record<string, unknown>;
		const right = b as Record<string, unknown>;
		const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
		return [...keys].every((key) => same(left[key], right[key]));
	}
	return a === b;
}

function setText(component: ICAL.Component, name: string, value?: string) {
	component.removeAllProperties(name);
	if (value) {
		component.addPropertyWithValue(name, value);
	}
}

// Written like ts-caldav's `addAlarms`, so an override gets the same VALARMs
// the master does.
function setAlarms(component: ICAL.Component, alarms: Alarm[]) {
	for (const valarm of component.getAllSubcomponents("valarm")) {
		component.removeSubcomponent(valarm);
	}
	for (const alarm of alarms) {
		const valarm = new ICAL.Component("valarm");
		valarm.addPropertyWithValue("trigger", alarm.trigger);
		valarm.addPropertyWithValue("action", alarm.action);
		if (alarm.action === "DISPLAY" && alarm.description) {
			valarm.addPropertyWithValue("description", alarm.description);
		} else if (alarm.action === "EMAIL") {
			if (alarm.summary) {
				valarm.addPropertyWithValue("summary", alarm.summary);
			}
			if (alarm.description) {
				valarm.addPropertyWithValue("description", alarm.description);
			}
			for (const attendee of alarm.attendees) {
				valarm.addPropertyWithValue("attendee", attendee);
			}
		}
		component.addSubcomponent(valarm);
	}
}

// Written like ts-caldav's `amendCustomField`: properties whose value stays
// keep their parameters, the others are removed, new values are added.
function setCustomField(
	component: ICAL.Component,
	name: string,
	value: string | string[] | undefined
) {
	const remaining = [value ?? []].flat();
	for (const prop of component.getAllProperties(name)) {
		const index = remaining.indexOf(String(prop.getFirstValue()));
		if (index === -1) {
			component.removeProperty(prop);
		} else {
			remaining.splice(index, 1);
		}
	}
	for (const v of remaining) {
		component.addPropertyWithValue(name, v);
	}
}

function customField(event: Event, name: string) {
	return event.customFields?.[name];
}

// An occurrence's start the way list_events shows it.
function startLabel(event: Event): string {
	return event.wholeDay
		? wholeDaySpan(event).start
		: new Date(event.start).toISOString();
}

function attendeeChange(
	override: Event,
	next: string | string[] | undefined
): string | undefined {
	const before = readScheduling(override.customFields).attendees;
	const after = readScheduling(
		next === undefined ? {} : { attendee: next }
	).attendees;
	const missingFrom = (list: string[]) => (email: string) =>
		!list.some((other) => other.toLowerCase() === email.toLowerCase());
	const removed = before.filter(missingFrom(after));
	const added = after.filter(missingFrom(before));
	const parts = [
		removed.length > 0 && `removed ${removed.join(", ")}`,
		added.length > 0 && `added ${added.join(", ")}`,
	].filter((part) => part !== false);
	return parts.length > 0
		? `${startLabel(override)}: ${parts.join("; ")}`
		: undefined;
}

// Copies each changed field but the attendees onto an override whose value
// equals the master's before the call. True when it copied any.
function inheritChange(
	component: ICAL.Component,
	override: Event,
	master: Event,
	change: SeriesChange
): boolean {
	let edited = false;
	for (const field of TEXT_FIELDS) {
		if (field in change && same(override[field], master[field])) {
			setText(component, field, change[field]);
			edited = true;
		}
	}
	if (change.alarms && same(override.alarms, master.alarms)) {
		setAlarms(component, change.alarms);
		edited = true;
	}
	const { attendee: _attendee, ...inherited } = change.customFields ?? {};
	for (const [name, value] of Object.entries(inherited)) {
		if (same(customField(override, name), customField(master, name))) {
			setCustomField(component, name, value);
			edited = true;
		}
	}
	return edited;
}

// Gives an override the series' new attendee list, and the series' organizer
// when it gets attendees without one. Returns the change for the result when
// the override had its own list and someone left or joined it.
function replaceAttendees(
	component: ICAL.Component,
	override: Event,
	master: Event,
	change: SeriesChange
): string | undefined {
	const next = change.customFields?.attendee;
	setCustomField(component, "attendee", next);
	if (
		!isEmpty(next) &&
		change.seriesOrganizer &&
		!component.hasProperty("organizer")
	) {
		setCustomField(component, "organizer", change.seriesOrganizer);
	}
	const ownList = !same(
		customField(override, "attendee"),
		customField(master, "attendee")
	);
	return ownList ? attendeeChange(override, next) : undefined;
}

/**
 * The stored resource with `change` copied onto every override whose value of
 * a changed field equals the master's value before the call; an override with
 * its own value keeps it, except its attendees: a new attendee list replaces
 * every override's. DTSTART, DTEND and RECURRENCE-ID of an override are never
 * touched.
 *
 * `events` are the components ts-caldav parsed from the one resource, in file
 * order (one per VEVENT), and `master` is the one without a RECURRENCE-ID.
 */
export function inheritToOverrides(
	events: Event[],
	master: Event,
	change: SeriesChange
): SeriesUpdate {
	const unchanged: SeriesUpdate = { attendeeChanges: [], ics: undefined };
	if (!master.ics || master.recurrenceId || events.length < 2) {
		return unchanged;
	}
	let vcalendar: ICAL.Component;
	try {
		// ical.js misreads an extended-form UNTIL, which ts-caldav repairs
		// before parsing too; written back unrepaired it breaks the RRULE.
		vcalendar = new ICAL.Component(ICAL.parse(normalizeUntil(master.ics)));
	} catch {
		// Calendar data ts-caldav could read but ical.js cannot: the master
		// update alone, as before.
		return unchanged;
	}
	const vevents = vcalendar.getAllSubcomponents("vevent");
	if (vevents.length !== events.length) {
		return unchanged;
	}

	const replacesAttendees =
		change.customFields !== undefined && "attendee" in change.customFields;
	const changes: { at: number; line: string }[] = [];
	let edited = false;
	vevents.forEach((component, i) => {
		const override = events[i];
		if (!override?.recurrenceId || override.uid !== master.uid) {
			return;
		}
		if (inheritChange(component, override, master, change)) {
			edited = true;
		}
		if (replacesAttendees) {
			const line = replaceAttendees(component, override, master, change);
			if (line) {
				changes.push({ at: new Date(override.start).getTime(), line });
			}
			edited = true;
		}
	});
	return {
		attendeeChanges: changes
			.sort((a, b) => a.at - b.at)
			.map(({ line }) => line),
		ics: edited ? vcalendar.toString() : undefined,
	};
}
