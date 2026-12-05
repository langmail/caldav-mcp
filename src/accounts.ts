import type { CalDAVClient } from "ts-caldav";
import {
	redactCredentials,
	toAbsoluteUrl,
	toCalendarPath,
} from "./tools/caldav-href.js";

interface Account {
	/**
	 * Clients for the account's `CALDAV_*_CALENDAR_HOMES`: extra calendar homes
	 * or single calendars outside its own home, all with its credentials.
	 */
	calendarHomes?: readonly CalDAVClient[] | undefined;
	client: CalDAVClient;
	name?: string | undefined;
}

/** The client to use for a calendar, and the calendar path to hand it. */
interface CalendarTarget {
	calendarUrl: string;
	client: CalDAVClient;
}

/** Compares calendar URLs with or without a trailing slash. */
function sameCalendar(url: string): string {
	return url.endsWith("/") ? url.slice(0, -1) : url;
}

function absolute(url: string, client: CalDAVClient): string {
	return toAbsoluteUrl(url, client.baseUrl);
}

function calendarPath(url: string, client: CalDAVClient): string {
	return toCalendarPath(url, client.baseUrl, client.calendarHome);
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

type ListedCalendar = Awaited<ReturnType<CalDAVClient["getCalendars"]>>[number];

/**
 * The configured CalDAV accounts. With one account every calendar URL goes to
 * its client as before. With several, a calendar URL goes to the first
 * account whose calendar list contains it, so tools need no account input.
 */
export class Accounts {
	readonly #accounts: readonly Account[];
	readonly #known = new Map<Account, Set<string>>();

	constructor(accounts: readonly Account[]) {
		this.#accounts = accounts;
	}

	/**
	 * Every account's calendars with absolute URLs, tagged with `account` when
	 * there are several, and the calendars that could not be listed. One
	 * unreachable account or calendar home doesn't hide the others; all of
	 * them failing throws.
	 */
	async listCalendars() {
		const results = await Promise.all(
			this.#accounts.map((account) => this.#list(account))
		);
		const calendars = results.flatMap((result, i) =>
			this.#accounts.length > 1
				? result.calendars.map((calendar) => ({
						...calendar,
						account: this.#accounts[i]?.name,
					}))
				: result.calendars
		);
		const failures = results.flatMap((result) => result.failures);
		const sources = results.reduce((sum, result) => sum + result.sources, 0);
		const failed = results.reduce((sum, result) => sum + result.failed, 0);
		const [first] = results.flatMap((result) => result.errors);
		if (failed > 0 && failed === sources && first !== undefined) {
			throw first;
		}
		return { calendars, failures };
	}

	async forCalendar(calendarUrl: string): Promise<CalendarTarget> {
		const [only] = this.#accounts;
		if (this.#accounts.length === 1 && only) {
			return {
				calendarUrl: calendarPath(calendarUrl, only.client),
				client: only.client,
			};
		}
		// A calendar created since the last listing is not known yet.
		const account =
			this.#find(calendarUrl) ??
			(await this.#refresh().then(() => this.#find(calendarUrl)));
		if (!account) {
			throw new Error(
				`No configured account has a calendar at ${calendarUrl}. Call list_calendars and pass a calendar's url unchanged.`
			);
		}
		return {
			calendarUrl: calendarPath(calendarUrl, account.client),
			client: account.client,
		};
	}

	/** Lists one account: its calendar home, then its extra calendar homes. */
	async #list(account: Account) {
		const clients = [account.client, ...(account.calendarHomes ?? [])];
		const listed = await Promise.allSettled(
			clients.map((client) => client.getCalendars())
		);
		const calendars: (ListedCalendar & { url: string })[] = [];
		const errors: unknown[] = [];
		const failures: string[] = [];
		const seen = new Set<string>();
		listed.forEach((result, i) => {
			const client = clients[i] as CalDAVClient;
			// Printed to the model, so never as configured: an entry may carry
			// a userinfo that this code did not store.
			const home = redactCredentials(client.calendarHome ?? "");
			if (result.status === "rejected") {
				errors.push(result.reason);
				const reason = messageOf(result.reason);
				failures.push(
					i === 0
						? `Could not list the calendars of account ${account.name}: ${reason}`
						: `Could not list the calendars at ${home}: ${reason}`
				);
				return;
			}
			// An extra entry that finds nothing is a configuration error: a home
			// that holds no calendars, or a collection that is not a calendar.
			if (i > 0 && result.value.length === 0) {
				failures.push(
					`No calendars found at ${home}: a calendar home holds calendars, and a single calendar supports events or tasks.`
				);
				return;
			}
			for (const calendar of result.value) {
				const url = absolute(calendar.url, client);
				const key = sameCalendar(url);
				if (seen.has(key)) {
					continue;
				}
				seen.add(key);
				calendars.push({ ...calendar, url });
			}
		});
		// A failing home keeps the URLs it answered with last time, so routing
		// still works while the server has a bad minute.
		const previous = this.#known.get(account);
		if (errors.length === 0 || !previous) {
			this.#remember(
				account,
				calendars.map((calendar) => calendar.url)
			);
		} else {
			this.#remember(account, [
				...previous,
				...calendars.map((calendar) => calendar.url),
			]);
		}
		return {
			calendars,
			errors,
			failed: errors.length,
			failures,
			sources: clients.length,
		};
	}

	#find(calendarUrl: string): Account | undefined {
		return this.#accounts.find((account) =>
			this.#known
				.get(account)
				?.has(sameCalendar(absolute(calendarUrl, account.client)))
		);
	}

	/** Keeps an account's last known calendars when it doesn't answer. */
	async #refresh() {
		await Promise.allSettled(
			this.#accounts.map((account) => this.#list(account))
		);
	}

	#remember(account: Account, urls: string[]) {
		this.#known.set(account, new Set(urls.map(sameCalendar)));
	}
}

export function singleAccount(client: CalDAVClient): Accounts {
	return new Accounts([{ client }]);
}
