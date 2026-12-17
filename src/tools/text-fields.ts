import { z } from "zod";

/** The free-text fields of an event or a task, as create_* takes them. */
export const createTextFields = {
	description: z
		.string()
		.optional()
		.describe("Notes or details, as plain text"),
	location: z
		.string()
		.optional()
		.describe(
			"Where it takes place, as free text such as an address or a room"
		),
	summary: z.string().describe("Title, as calendar and task apps show it"),
};

// An empty string reaches ts-caldav, which stores no value (or an empty one
// that it reads back as none), so list_* shows the field as gone.
/** The same fields as update_* takes them: omitted keeps the stored value. */
export const updateTextFields = {
	description: z
		.string()
		.optional()
		.describe(
			"New notes, as plain text; they replace the stored ones. An empty string removes them. Omit to keep them."
		),
	location: z
		.string()
		.optional()
		.describe(
			"New location, as free text; it replaces the stored one. An empty string removes it. Omit to keep it."
		),
	summary: z
		.string()
		.optional()
		.describe("New title. Omit to keep the stored one."),
};
