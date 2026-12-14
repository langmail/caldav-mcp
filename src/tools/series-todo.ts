import ICAL from "ical.js";
import type { Todo } from "ts-caldav";
import { normalizeUntil } from "./recurrence.js";

// A recurring task's resource can hold the series master (the VTODO without a
// RECURRENCE-ID) and overrides of single occurrences, in any order. ts-caldav
// 0.4.7 keeps a todo's RECURRENCE-ID only in `customFields`, so its
// `updateTodo` amends the first VTODO with the UID, whichever that is
// (upstream report: issue #315). This module picks the master and moves it to
// the front of the resource's ICS, so a change to the task lands on the
// series and the overrides stay as they were (issue #313).

const isOverride = (todo: Todo) =>
	todo.customFields?.["recurrence-id"] !== undefined;

/**
 * The series master among the todos read from one resource, with its `ics`
 * reordered so ts-caldav's `updateTodo` amends the master; the first todo
 * when the resource holds only overrides, as for an invitation to one
 * occurrence.
 */
export function seriesTodo(todos: Todo[]): Todo | undefined {
	const master = todos.find((todo) => !isOverride(todo));
	if (!master) {
		return todos[0];
	}
	if (master.ics === undefined || master === todos[0]) {
		return master;
	}
	return { ...master, ics: masterFirst(master.ics) };
}

function masterFirst(ics: string): string {
	let vcalendar: ICAL.Component;
	try {
		// ical.js misreads an extended-form UNTIL, which ts-caldav repairs
		// before parsing too; written back unrepaired it breaks the RRULE.
		vcalendar = new ICAL.Component(ICAL.parse(normalizeUntil(ics)));
	} catch {
		// Calendar data ts-caldav could read but ical.js cannot: leave the
		// order as stored.
		return ics;
	}
	const vtodos = vcalendar.getAllSubcomponents("vtodo");
	const master = vtodos.find((vtodo) => !vtodo.hasProperty("recurrence-id"));
	if (!master) {
		return ics;
	}
	for (const vtodo of vtodos) {
		vcalendar.removeSubcomponent(vtodo);
	}
	for (const vtodo of [master, ...vtodos.filter((v) => v !== master)]) {
		vcalendar.addSubcomponent(vtodo);
	}
	return vcalendar.toString();
}
