import type { CalDAVClient, Calendar } from "ts-caldav";
import { toAbsoluteUrl, toCalendarPath } from "./tools/caldav-href.js";

interface Account {
	client: CalDAVClient;
	name?: string | undefined;
}

/** The client to use for a calendar, and the calendar path to hand it. */
export interface CalendarTarget {
	calendarUrl: string;
	client: CalDAVClient;
}

/**
 * What names a calendar in a tool's output: its `url` as list_calendars
 * returns it, its display name, and its account when there are several.
 */
export interface CalendarLabel {
	account?: string | undefined;
	calendar?: string;
	calendarUrl: string;
}

/** A calendar to read, with the label its entries carry. */
interface LabelledCalendar {
	label: CalendarLabel;
	/** Its client and path; throws for a calendar off the configured server. */
	target: () => CalendarTarget;
}

/** What every tool call fails with when the server has no account. */
export const NOT_CONFIGURED =
	"No CalDAV account is configured on this server. Set CALDAV_BASE_URL, CALDAV_USERNAME and CALDAV_PASSWORD in the server's environment (or CALDAV_ACCOUNTS with CALDAV_<NAME>_BASE_URL, _USERNAME and _PASSWORD for several accounts), then restart the server.";

/** The iCalendar components a tool lists. */
type Component = "VEVENT" | "VTODO";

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

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** A calendar that takes `component`, or one whose server named none. */
function takes(calendar: Calendar, component: Component): boolean {
	const components = calendar.supportedComponents;
	return components.length === 0 || components.includes(component);
}

/**
 * The configured CalDAV accounts. With one account every calendar URL goes to
 * its client as before. With several, a calendar URL goes to the first
 * account whose calendar list contains it, so tools need no account input.
 * With none, every method a tool starts with throws NOT_CONFIGURED.
 */
export class Accounts {
	readonly #accounts: readonly Account[];
	/** Each account's last listed calendars, absolute, by `sameCalendar` URL. */
	readonly #known = new Map<Account, Map<string, Calendar>>();

	constructor(accounts: readonly Account[]) {
		this.#accounts = accounts;
	}

	/**
	 * Every account's calendars with absolute URLs, tagged with `account` when
	 * there are several, and the accounts that could not be listed. One
	 * unreachable account doesn't hide the others; all of them failing throws.
	 */
	async listCalendars() {
		const { listed, failures } = await this.#listAll();
		return {
			calendars: listed.flatMap(({ account, calendars }) =>
				this.#accounts.length > 1
					? calendars.map((calendar) => ({
							...calendar,
							account: account.name,
						}))
					: calendars
			),
			failures,
		};
	}

	/**
	 * Every calendar of every account that takes `component`, in
	 * listCalendars order, each with the label its entries carry, and the
	 * accounts that could not be listed. All accounts failing throws.
	 */
	async calendarsTaking(component: Component) {
		const { listed, failures } = await this.#listAll();
		const calendars: LabelledCalendar[] = listed.flatMap(
			({ account, calendars: all }) =>
				all
					.filter((calendar) => takes(calendar, component))
					.map((calendar) => ({
						label: this.#label(account, calendar),
						target: () => ({
							calendarUrl: calendarPath(calendar.url, account.client),
							client: account.client,
						}),
					}))
		);
		return { calendars, failures };
	}

	async forCalendar(calendarUrl: string): Promise<CalendarTarget> {
		this.#requireAccount();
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

	/**
	 * The label for a calendar URL a tool was given, from the last listing or
	 * a new one. A calendar that isn't listed, or a listing that fails, still
	 * gets its absolute URL, so the call itself never fails here.
	 */
	async labelFor(calendarUrl: string): Promise<CalendarLabel> {
		const known =
			this.#lookup(calendarUrl) ??
			(await this.#refresh().then(() => this.#lookup(calendarUrl)));
		if (known) {
			return this.#label(known.account, known.calendar);
		}
		const [only] = this.#accounts;
		return {
			calendarUrl: only ? absolute(calendarUrl, only.client) : calendarUrl,
		};
	}

	#label(account: Account, calendar: Calendar): CalendarLabel {
		return {
			...(this.#accounts.length > 1 && { account: account.name }),
			calendar: calendar.displayName,
			calendarUrl: calendar.url,
		};
	}

	#requireAccount() {
		if (this.#accounts.length === 0) {
			throw new Error(NOT_CONFIGURED);
		}
	}

	/** Lists every account, remembering what each one returned. */
	async #listAll() {
		this.#requireAccount();
		const results = await Promise.allSettled(
			this.#accounts.map(async (account) => {
				const calendars = (await account.client.getCalendars()).map(
					(calendar) => ({
						...calendar,
						url: absolute(calendar.url, account.client),
					})
				);
				this.#remember(account, calendars);
				return { account, calendars };
			})
		);
		const listed = results.flatMap((result) =>
			result.status === "fulfilled" ? [result.value] : []
		);
		const failures = results.flatMap((result, i) =>
			result.status === "rejected"
				? [{ account: this.#accounts[i]?.name, error: result.reason }]
				: []
		);
		const [first] = failures;
		if (first && failures.length === results.length) {
			throw first.error;
		}
		return {
			failures: failures.map(
				({ account, error }) =>
					`Could not list the calendars of account ${account}: ${message(error)}`
			),
			listed,
		};
	}

	#find(calendarUrl: string): Account | undefined {
		return this.#lookup(calendarUrl)?.account;
	}

	#lookup(
		calendarUrl: string
	): { account: Account; calendar: Calendar } | undefined {
		for (const account of this.#accounts) {
			const calendar = this.#known
				.get(account)
				?.get(sameCalendar(absolute(calendarUrl, account.client)));
			if (calendar) {
				return { account, calendar };
			}
		}
	}

	/** Keeps an account's last known calendars when it doesn't answer. */
	async #refresh() {
		await this.#listAll().catch(() => undefined);
	}

	#remember(account: Account, calendars: Calendar[]) {
		this.#known.set(
			account,
			new Map(
				calendars.map((calendar) => [sameCalendar(calendar.url), calendar])
			)
		);
	}
}

export function singleAccount(client: CalDAVClient): Accounts {
	return new Accounts([{ client }]);
}
