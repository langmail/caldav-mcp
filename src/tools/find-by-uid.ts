import type { CalDAVClient, Event, Todo } from "ts-caldav";
import { CalDAVError } from "ts-caldav";
import { hrefFor } from "./caldav-href.js";

// CalDAV doesn't tie an object's filename to its UID (RFC 4791 §4.1), and
// many clients store `<calendar>/abc.ics` with `UID:abc@host`. These helpers
// try the uid-derived href first, which is where ts-caldav and most clients
// put objects, and only when nothing is there list the calendar and take the
// object whose uid matches. ts-caldav does the same lookup internally but
// keeps it private.

async function itemsByUid<T extends { uid: string }>(
	uid: string,
	atUidHref: () => Promise<T[]>,
	listCalendar: () => Promise<T[]>
): Promise<T[]> {
	const items = await atUidHref();
	if (items.length > 0) {
		return items;
	}
	return (await listCalendar()).filter((item) => item.uid === uid);
}

/**
 * The VEVENTs of the resource that holds `uid`: a recurring series' master
 * and its overrides. Empty when the calendar has no such event.
 */
export function eventsByUid(
	client: CalDAVClient,
	calendarUrl: string,
	uid: string
): Promise<Event[]> {
	return itemsByUid(
		uid,
		() => client.getEventsByHref(calendarUrl, [hrefFor(calendarUrl, uid)]),
		() => client.getEvents(calendarUrl, { all: true })
	);
}

/** The VTODOs of the resource that holds `uid`; empty when there is none. */
export function todosByUid(
	client: CalDAVClient,
	calendarUrl: string,
	uid: string
): Promise<Todo[]> {
	return itemsByUid(
		uid,
		() => client.getTodosByHref(calendarUrl, [hrefFor(calendarUrl, uid)]),
		() => client.getTodos(calendarUrl)
	);
}

export interface ObjectRef<T> {
	etag: string | undefined;
	href: string;
	/** The resource's components, when the lookup listed the calendar. */
	items?: T[];
}

/**
 * The href and ETag of the object that holds `uid`, for a delete. When the
 * calendar has no such object, the uid-derived href's 404 is rethrown, so
 * callers report a missing object as they did before the lookup.
 */
async function refByUid<T extends Event | Todo>(
	client: CalDAVClient,
	calendarUrl: string,
	uid: string,
	listCalendar: () => Promise<T[]>
): Promise<ObjectRef<T>> {
	const href = hrefFor(calendarUrl, uid);
	try {
		return { etag: await client.getETag(href), href };
	} catch (error) {
		if (!(error instanceof CalDAVError && error.status === 404)) {
			throw error;
		}
		const items = (await listCalendar()).filter((item) => item.uid === uid);
		const [found] = items;
		if (!found) {
			throw error;
		}
		return { etag: found.etag, href: found.href, items };
	}
}

export function eventRefByUid(
	client: CalDAVClient,
	calendarUrl: string,
	uid: string
): Promise<ObjectRef<Event>> {
	return refByUid(client, calendarUrl, uid, () =>
		client.getEvents(calendarUrl, { all: true })
	);
}

export function todoRefByUid(
	client: CalDAVClient,
	calendarUrl: string,
	uid: string
): Promise<ObjectRef<Todo>> {
	return refByUid(client, calendarUrl, uid, () => client.getTodos(calendarUrl));
}
