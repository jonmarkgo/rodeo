import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	attendeeBody,
	decrypt,
	encrypt,
	failure,
	guessQuestions,
	hasAgreed,
	isOwed,
	profileBlanks,
} from './mlh';

const questions = {
	agreement: 'q-agree',
	first_name: 'q-first',
	last_name: 'q-last',
	phone_number: 'q-phone',
	school_name: 'q-school',
	tshirt: 'q-shirt',
	dietary_preferences: 'q-diet',
	country_of_residence: 'q-country',
};
const connection = { scanAction: 'Check-in', questions };
const hacker = (changes: Record<string, unknown> = {}) =>
	({
		authUser: { email: 'ada@example.com', roles: ['HACKER'], verifiedEmail: true },
		application: { 'q-agree': true },
		scanCount: { 'Check-in': 1 },
		mlhSync: null,
		...changes,
	}) as any;

describe('who is sent', () => {
	it('is a verified hacker who agreed and checked in', () => {
		expect(isOwed(hacker(), connection)).toBe(true);
	});

	it.each([
		['did not agree', { application: { 'q-agree': false } }],
		['was never asked', { application: {} }],
		['has an unexpected answer', { application: { 'q-agree': 'false' } }],
		['was only scanned for something else', { scanCount: { Lunch: 2 } }],
		['is a judge', { authUser: { roles: ['JUDGE'], verifiedEmail: true } }],
		['has an unverified email', { authUser: { roles: ['HACKER'], verifiedEmail: false } }],
		['was already sent', { mlhSync: { sentAt: new Date(), queuedAt: null, lastError: null } }],
		['was refused', { mlhSync: { sentAt: null, queuedAt: null, lastError: 'Canceled' } }],
	])('is not someone who %s', (_, changes) => {
		expect(isOwed(hacker(changes), connection)).toBe(false);
	});

	it('includes someone waiting to be tried again', () => {
		const mlhSync = { sentAt: null, queuedAt: new Date(), lastError: 'Timed out' };
		expect(isOwed(hacker({ mlhSync }), connection)).toBe(true);
	});

	it('is nobody when no sharing question is chosen', () => {
		expect(
			isOwed(hacker({ application: { undefined: true } }), { ...connection, questions: {} }),
		).toBe(false);
		expect(hasAgreed({ undefined: true }, {})).toBe(false);
	});
});

it('sorts failures into final, later and rate limited', () => {
	expect([0, 401, 403, 404, 409, 500, 503].map(failure)).toEqual(Array(7).fill('later'));
	expect(failure(429)).toBe('limited');
	expect([400, 422].map(failure)).toEqual(['final', 'final']);
});

describe('attendee details', () => {
	const application = {
		'q-first': ' Ada ',
		'q-last': 'Lovelace',
		'q-phone': 5125550100,
		'q-school': ['UT Austin'],
	};

	it('are cleaned up and never include a status', () => {
		expect(attendeeBody(hacker({ application }), questions)).toEqual({
			email: 'ada@example.com',
			first_name: 'Ada',
			last_name: 'Lovelace',
			phone_number: '5125550100',
			school_name: 'UT Austin',
		});
	});

	it('leave out blank answers', () => {
		const blank = { 'q-first': null, 'q-last': '', 'q-school': [], 'q-phone': undefined };
		expect(attendeeBody(hacker({ application: blank }), questions)).toEqual({
			email: 'ada@example.com',
		});
	});

	it('use the connected MLH email', () => {
		const mlhSync = { mlhEmail: 'ada@mlh.example' };
		expect(attendeeBody(hacker({ mlhSync }), questions).email).toBe('ada@mlh.example');
	});

	it('split a full name when one question covers both', () => {
		const oneName = { first_name: 'q', last_name: 'q' };
		const named = (q: string) => attendeeBody(hacker({ application: { q } }), oneName);
		expect(named('J. Random Hacker')).toMatchObject({
			first_name: 'J. Random',
			last_name: 'Hacker',
		});
		expect(named('Prince')).toEqual({ email: 'ada@example.com', first_name: 'Prince' });
	});
});

describe('MLH profile', () => {
	const application = {
		'q-shirt': 'XXL',
		'q-diet': ['Vegan', 'Nut allergy'],
		'q-country': 'Canada',
	};

	it('gets every blank filled', () => {
		const filled = {
			clothing_sizes: { tshirt: { preference: 'unisex', unisex_size: '2XL' } },
			dietary_preferences: 'Vegan, Nut allergy',
			country_of_residence: 'CA',
		};
		expect(profileBlanks(null, application, questions)).toEqual(filled);
		expect(
			profileBlanks(
				{ clothing_sizes: { tshirt: {} }, dietary_preferences: '', country_of_residence: null },
				application,
				questions,
			),
		).toEqual(filled);
	});

	it('never has an answer replaced', () => {
		const profile = {
			clothing_sizes: { tshirt: { preference: 'womens', womens_size: 'M' } },
			dietary_preferences: 'Halal',
			country_of_residence: 'US',
		};
		expect(profileBlanks(profile, application, questions)).toEqual({});
	});

	it('is not sent answers MLH would not understand', () => {
		const odd = { 'q-shirt': 'Huge', 'q-country': 'Narnia', 'q-diet': null };
		expect(profileBlanks(null, odd, questions)).toEqual({});
	});

	it.each([
		['Germany', 'DE'],
		['Vietnam', 'VN'],
		['Serbia', 'RS'],
		['France', 'FR'],
		['UK', 'GB'],
	])('sends the current code for %s, not a retired one', (country, code) => {
		expect(profileBlanks(null, { 'q-country': country }, questions)).toEqual({
			country_of_residence: code,
		});
	});

	it('accepts a country code', () => {
		expect(profileBlanks(null, { 'q-country': 'gb' }, questions)).toEqual({
			country_of_residence: 'GB',
		});
	});
});

it('guesses which question is which', () => {
	const ask = (id: string, label: string, type = 'SENTENCE') => ({ id, label, type }) as any;
	expect(
		guessQuestions([
			ask('conduct', 'I have read the MLH Code of Conduct', 'CHECKBOX'),
			ask('share', 'I authorize you to share my information with Major League Hacking', 'CHECKBOX'),
			ask('name', 'Name'),
			ask('parent', 'Emergency contact phone'),
			ask('phone', 'Phone number'),
			ask('school', 'What university do you attend?', 'DROPDOWN'),
			ask('shirt', 'Shirt size', 'RADIO'),
			ask('diet', 'Dietary restrictions', 'DROPDOWN'),
			ask('resume', 'School transcript', 'FILE'),
		]),
	).toEqual({
		agreement: 'share',
		first_name: 'name',
		last_name: 'name',
		phone_number: 'phone',
		school_name: 'school',
		tshirt: 'shirt',
		dietary_preferences: 'diet',
	});
});

describe('token encryption', () => {
	beforeEach(() => vi.stubEnv('MLH_CLIENT_SECRET', 'secret'));

	it('round trips without revealing the token', () => {
		const stored = encrypt('token-123');
		expect(stored).not.toContain('token-123');
		expect(encrypt('token-123')).not.toBe(stored);
		expect(decrypt(stored)).toBe('token-123');
	});

	it('fails with a different secret', () => {
		const stored = encrypt('token-123');
		vi.stubEnv('MLH_CLIENT_SECRET', 'changed');
		expect(() => decrypt(stored)).toThrow();
	});
});
