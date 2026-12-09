import { redactCredentials } from "./tools/caldav-href.js";

export interface AccountConfig {
	baseUrl: string;
	/**
	 * Calendar homes and single calendars outside the account's own calendar
	 * home, as absolute URLs on the account's server.
	 */
	calendarHomes?: string[];
	/** Set only when the accounts come from `CALDAV_ACCOUNTS`. */
	name?: string;
	password: string;
	username: string;
}

const ACCOUNT_NAME = /^[A-Za-z0-9_]+$/u;
const SETTINGS = [
	["baseUrl", "BASE_URL"],
	["username", "USERNAME"],
	["password", "PASSWORD"],
] as const;

function splitList(value: string | undefined): string[] {
	return (value ?? "")
		.split(",")
		.map((entry) => entry.trim())
		.filter(Boolean);
}

/**
 * Reads a `CALDAV_*_CALENDAR_HOMES` value: absolute URLs or paths on the
 * account's server. ts-caldav sends its Basic credentials to whatever host a
 * URL names, so an entry on another origin is rejected here, at the one place
 * the operator's configuration enters. Credentials in an entry or the base
 * URL are dropped: the account authenticates with its own username and
 * password, and these URLs are printed and returned by `list_calendars`.
 */
function parseCalendarHomes(
	variable: string,
	value: string | undefined,
	baseUrl: string
): string[] | undefined {
	const entries = splitList(value);
	if (entries.length === 0) {
		return undefined;
	}
	let base: URL;
	try {
		base = new URL(baseUrl);
	} catch (error) {
		throw new Error(
			`${variable} is set, but ${variable.replace("_CALENDAR_HOMES", "_BASE_URL")} is not an absolute URL: "${redactCredentials(baseUrl)}"`,
			{ cause: error }
		);
	}
	return entries.map((entry) => {
		let url: URL;
		try {
			url = new URL(entry, base);
		} catch (error) {
			throw new Error(
				`${variable}: "${redactCredentials(entry)}" is not a URL or path`,
				{ cause: error }
			);
		}
		if (url.origin !== base.origin) {
			throw new Error(
				`${variable}: "${redactCredentials(entry)}" is not on the account's server ${base.origin}. Credentials go only to the configured CalDAV server.`
			);
		}
		// Ignored rather than used, so a URL shown to an operator or the model
		// never carries a password.
		url.username = "";
		url.password = "";
		return url.toString();
	});
}

/**
 * The one unnamed account from `CALDAV_BASE_URL`, `CALDAV_USERNAME` and
 * `CALDAV_PASSWORD`, or none when all three are empty, so the server can
 * start and list its tools without an account (directories do that).
 */
function singleAccountConfig(env: NodeJS.ProcessEnv): AccountConfig[] {
	const baseUrl = env.CALDAV_BASE_URL || "";
	const username = env.CALDAV_USERNAME || "";
	const password = env.CALDAV_PASSWORD || "";
	const missing = SETTINGS.map(([, suffix]) => `CALDAV_${suffix}`).filter(
		(variable) => !env[variable]
	);
	const homes = splitList(env.CALDAV_CALENDAR_HOMES);
	if (missing.length === SETTINGS.length && homes.length === 0) {
		return [];
	}
	if (missing.length > 0) {
		throw new Error(
			missing.length === SETTINGS.length
				? "CALDAV_CALENDAR_HOMES is set, but no account is: set CALDAV_BASE_URL, CALDAV_USERNAME and CALDAV_PASSWORD too."
				: `These variables are missing: ${missing.join(", ")}. Set all of CALDAV_BASE_URL, CALDAV_USERNAME and CALDAV_PASSWORD, or none of them to start without an account.`
		);
	}
	// The base URL is printed in errors and used to build every URL, so a
	// userinfo in it is dropped like one in a calendar home.
	const account: AccountConfig = {
		baseUrl: redactCredentials(baseUrl),
		password,
		username,
	};
	const calendarHomes = parseCalendarHomes(
		"CALDAV_CALENDAR_HOMES",
		env.CALDAV_CALENDAR_HOMES,
		account.baseUrl
	);
	if (calendarHomes) {
		account.calendarHomes = calendarHomes;
	}
	return [account];
}

/**
 * Reads the CalDAV accounts from the environment. `CALDAV_ACCOUNTS` names
 * several accounts, each configured by `CALDAV_<NAME>_BASE_URL`, `_USERNAME`
 * and `_PASSWORD`; without it, the plain `CALDAV_BASE_URL`, `CALDAV_USERNAME`
 * and `CALDAV_PASSWORD` form the one unnamed account. Nothing set means no
 * account.
 *
 * `CALDAV_CALENDAR_HOMES`, or `CALDAV_<NAME>_CALENDAR_HOMES` per named
 * account, adds calendar homes and single calendars outside the account's
 * own calendar home.
 */
export function parseAccountsConfig(env: NodeJS.ProcessEnv): AccountConfig[] {
	const names = splitList(env.CALDAV_ACCOUNTS);
	if (names.length === 0) {
		return singleAccountConfig(env);
	}

	const seen = new Set<string>();
	for (const name of names) {
		if (!ACCOUNT_NAME.test(name)) {
			throw new Error(
				`CALDAV_ACCOUNTS: invalid account name "${name}": use only letters, digits and _`
			);
		}
		const key = name.toUpperCase();
		if (seen.has(key)) {
			throw new Error(`CALDAV_ACCOUNTS: account "${name}" is listed twice`);
		}
		seen.add(key);
	}
	if (splitList(env.CALDAV_CALENDAR_HOMES).length > 0) {
		throw new Error(
			"CALDAV_CALENDAR_HOMES is only for the single-account setup; set CALDAV_<NAME>_CALENDAR_HOMES for each named account"
		);
	}

	const missing: string[] = [];
	const accounts = names.map((name) => {
		const account: AccountConfig = {
			baseUrl: "",
			name,
			password: "",
			username: "",
		};
		for (const [field, suffix] of SETTINGS) {
			const variable = `CALDAV_${name.toUpperCase()}_${suffix}`;
			const value = env[variable];
			if (value) {
				account[field] = value;
			} else {
				missing.push(variable);
			}
		}
		// The base URL is printed in errors and used to build every URL, so a
		// userinfo in it is dropped like one in a calendar home.
		account.baseUrl = redactCredentials(account.baseUrl);
		return account;
	});
	if (missing.length > 0) {
		throw new Error(
			`CALDAV_ACCOUNTS is set, but these variables are missing: ${missing.join(", ")}`
		);
	}
	for (const [i, account] of accounts.entries()) {
		const variable = `CALDAV_${names[i]?.toUpperCase()}_CALENDAR_HOMES`;
		const calendarHomes = parseCalendarHomes(
			variable,
			env[variable],
			account.baseUrl
		);
		if (calendarHomes) {
			account.calendarHomes = calendarHomes;
		}
	}
	return accounts;
}
