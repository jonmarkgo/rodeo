import type { AuthUser, MlhSync, Question } from '@prisma/client';
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

/**
 * Rules for what Rodeo sends to MLH. Nothing here touches the database or
 * the network; see mlh-sync.ts for that.
 */

/** What an organizer can match to an application question. */
export const MLH_FIELDS = {
	agreement: 'Agrees to share their details with MLH',
	first_name: 'First name',
	last_name: 'Last name',
	phone_number: 'Phone number',
	school_name: 'School',
	tshirt: 'T-shirt size',
	dietary_preferences: 'Dietary needs',
	country_of_residence: 'Country',
};

export type MlhField = keyof typeof MLH_FIELDS;

/** Maps each field to the ID of the question that answers it. */
export type MlhQuestions = Partial<Record<MlhField, string>>;

type Application = Record<string, unknown>;

type Hacker = {
	authUser: Pick<AuthUser, 'email' | 'roles' | 'verifiedEmail'>;
	application: unknown;
	scanCount: unknown;
	mlhSync: MlhSync | null;
};

export type MlhProfile = {
	clothing_sizes?: { tshirt?: Record<string, string | null> | null } | null;
	dietary_preferences?: string | null;
	country_of_residence?: string | null;
} | null;

/**
 * Returns an answer as text, or undefined if it is blank. Dropdowns that
 * allow several choices are joined with commas.
 */
function answer(application: Application, questionId: string | undefined): string | undefined {
	const value = questionId === undefined ? undefined : application[questionId];
	const text = (Array.isArray(value) ? value : [value])
		.filter((part) => typeof part === 'string' || typeof part === 'number')
		.map((part) => String(part).trim())
		.filter(Boolean)
		.join(', ');
	return text || undefined;
}

/** Whether this person ticked the box to share their details with MLH. */
export function hasAgreed(application: unknown, questions: MlhQuestions): boolean {
	return (
		questions.agreement !== undefined &&
		(application as Application)?.[questions.agreement] === true
	);
}

/** Whether MLH should be told that this person checked in, and hasn't been yet. */
export function isOwed(
	user: Hacker,
	connection: { scanAction: string | null; questions: unknown },
): boolean {
	const scans = (user.scanCount ?? {}) as Record<string, unknown>;
	const sync = user.mlhSync;
	const refused = Boolean(sync?.lastError) && !sync?.queuedAt;
	return (
		user.authUser.roles.includes('HACKER') &&
		user.authUser.verifiedEmail &&
		hasAgreed(user.application, connection.questions as MlhQuestions) &&
		connection.scanAction !== null &&
		Number(scans[connection.scanAction] ?? 0) > 0 &&
		!sync?.sentAt &&
		!refused
	);
}

/**
 * Sorts a failed MLH response (0 means no response) into `final` (MLH
 * refused this person), `limited` (too many requests) or `later`.
 */
export function failure(status: number): 'final' | 'limited' | 'later' {
	if (status === 429) return 'limited';
	return status === 0 || status >= 500 || [401, 403, 404, 409].includes(status) ? 'later' : 'final';
}

/**
 * The body for MLH's add-attendee route. Never add a status here: MLH
 * ignores it and checks the person in.
 */
export function attendeeBody(
	user: Pick<Hacker, 'authUser' | 'application' | 'mlhSync'>,
	questions: MlhQuestions,
): Record<string, string> {
	const application = user.application as Application;
	let first = answer(application, questions.first_name);
	let last = answer(application, questions.last_name);
	if (first !== undefined && questions.first_name === questions.last_name) {
		const words = first.split(/\s+/);
		last = words.length > 1 ? words.pop() : undefined;
		first = words.join(' ');
	}
	const body = {
		email: user.mlhSync?.mlhEmail ?? user.authUser.email,
		first_name: first,
		last_name: last,
		phone_number: answer(application, questions.phone_number),
		school_name: answer(application, questions.school_name),
	};
	return Object.fromEntries(
		Object.entries(body).filter((entry): entry is [string, string] => entry[1] !== undefined),
	);
}

const SHIRT_SIZES = ['XS', 'S', 'M', 'L', 'XL', '2XL', '3XL'];

/** Turns a two-letter code or English country name into a two-letter code. */
function countryCode(country: string | undefined): string | undefined {
	if (country === undefined) return undefined;
	const names = new Intl.DisplayNames('en', { type: 'region', fallback: 'none' });
	const letters = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
	const wanted = country.toLowerCase();
	const found = letters
		.flatMap((a) => letters.map((b) => a + b))
		.find((code) => {
			const name = names.of(code)?.toLowerCase();
			return name !== undefined && (name === wanted || code.toLowerCase() === wanted);
		});
	// Retired codes have names too, such as DD for Germany, so this swaps in the current one
	return found && new Intl.Locale('und', { region: found }).region;
}

/** The changes that fill blanks in an MLH profile. Never includes a field MLH already has. */
export function profileBlanks(
	profile: MlhProfile,
	application: unknown,
	questions: MlhQuestions,
): Record<string, unknown> {
	const answers = application as Application;
	const blanks: Record<string, unknown> = {};

	const size = answer(answers, questions.tshirt)
		?.toUpperCase()
		.replace(/^XXXL$/, '3XL')
		.replace(/^XXL$/, '2XL');
	const hasShirt = Object.values(profile?.clothing_sizes?.tshirt ?? {}).some(Boolean);
	if (!hasShirt && size !== undefined && SHIRT_SIZES.includes(size)) {
		blanks.clothing_sizes = { tshirt: { preference: 'unisex', unisex_size: size } };
	}

	const diet = answer(answers, questions.dietary_preferences);
	if (!profile?.dietary_preferences && diet !== undefined) blanks.dietary_preferences = diet;

	const country = countryCode(answer(answers, questions.country_of_residence));
	if (!profile?.country_of_residence && country !== undefined) {
		blanks.country_of_residence = country;
	}
	return blanks;
}

/** Suggests which question answers each field. An organizer confirms it before anything is sent. */
export function guessQuestions(questions: Pick<Question, 'id' | 'label' | 'type'>[]): MlhQuestions {
	const asked = questions.filter(
		({ type, label }) =>
			type !== 'FILE' && type !== 'CHECKBOX' && !/emergency|parent|guardian/i.test(label),
	);
	const find = (...patterns: RegExp[]) =>
		patterns.map((pattern) => asked.find(({ label }) => pattern.test(label))?.id).find(Boolean);
	const fullName = /^\s*(your |full |legal )*name\W*$/i;
	const guesses: MlhQuestions = {
		agreement: questions.find(
			({ type, label }) =>
				type === 'CHECKBOX' && /\bMLH\b|major league hacking/i.test(label) && /shar/i.test(label),
		)?.id,
		first_name: find(/first name|given name/i, fullName),
		last_name: find(/last name|surname|family name/i, fullName),
		phone_number: find(/phone/i),
		school_name: find(/school|university|college/i),
		tshirt: find(/shirt/i),
		dietary_preferences: find(/diet/i),
		country_of_residence: find(/country/i),
	};
	return Object.fromEntries(Object.entries(guesses).filter(([, id]) => id !== undefined));
}

function encryptionKey(): Buffer {
	const secret = process.env.MLH_CLIENT_SECRET;
	if (!secret) throw new Error('MLH_CLIENT_SECRET is not set');
	return Buffer.from(hkdfSync('sha256', secret, '', 'rodeo-mlh-token', 32));
}

/** Encrypts a token for storage, with a key derived from MLH_CLIENT_SECRET. */
export function encrypt(token: string): string {
	const iv = randomBytes(12);
	const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
	const encrypted = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
	return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
}

/** Reverses `encrypt`. Throws if MLH_CLIENT_SECRET has changed since. */
export function decrypt(stored: string): string {
	const data = Buffer.from(stored, 'base64');
	const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), data.subarray(0, 12), {
		authTagLength: 16,
	});
	decipher.setAuthTag(data.subarray(12, 28));
	return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
}
