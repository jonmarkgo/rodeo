import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$lib/trpc/db');

import { encrypt } from '$lib/mlh';
import { prisma } from '../db';
import { router } from '../router';

const fetchMock = vi.fn();
const inAnHour = Math.floor(Date.now() / 1000) + 3600;
const event = (id: string, changes = {}) => ({
	id,
	name: `Event ${id}`,
	status: 'pending',
	starts_at: inAnHour,
	ends_at: inAnHour,
	...changes,
});
let stored: any;
const caller = () => router.createCaller({ cookies: { get: () => 'session' } } as any).mlh;
const settings = {
	enabled: true,
	eventId: 'e1',
	scanAction: 'Check-in',
	questions: { agreement: 'agree', first_name: 'name' },
	startAgain: false,
};
const savedSettings = () =>
	(vi.mocked(prisma.mlhConnection.update).mock.calls.at(-1)?.[0] as any)?.data;

beforeEach(() => {
	vi.stubEnv('MLH_CLIENT_ID', 'client');
	vi.stubEnv('MLH_CLIENT_SECRET', 'secret');
	stored = {
		id: 0,
		mlhUserId: 'u1',
		mlhUserName: 'Grace Hopper',
		accessToken: encrypt('plain-access'),
		refreshToken: encrypt('plain-refresh'),
		expiresAt: new Date(Date.now() + 3_600_000),
		enabled: false,
		eventId: null,
		eventName: null,
		scanAction: null,
		questions: {},
	};
	vi.mocked(prisma.mlhConnection.findUnique).mockImplementation((async () => stored) as any);
	vi.mocked(prisma.mlhConnection.findUniqueOrThrow).mockImplementation((async () => stored) as any);
	vi.mocked(prisma.$transaction).mockImplementation(async (work: any) =>
		typeof work === 'function' ? work(prisma) : Promise.all(work),
	);
	vi.mocked(prisma.authSession.findUnique).mockResolvedValue({
		expiresAt: new Date(Date.now() + 30 * 86_400_000),
		authUser: { roles: ['ADMIN'] },
	} as any);
	vi.mocked(prisma.settings.findUniqueOrThrow).mockResolvedValue({
		scanActions: ['Check-in', 'Lunch'],
	} as any);
	vi.mocked(prisma.question.findMany).mockResolvedValue([
		{ id: 'agree', type: 'CHECKBOX', label: 'Share my details with MLH' },
		{ id: 'name', type: 'SENTENCE', label: 'Name' },
	] as any);
	vi.mocked(prisma.user.findMany).mockResolvedValue([]);
	vi.mocked(prisma.mlhSync.findMany).mockResolvedValue([]);
	vi.mocked(prisma.mlhSync.count).mockResolvedValue(0);
	fetchMock
		.mockReset()
		.mockImplementation(
			async () =>
				new Response(
					JSON.stringify([
						event('e1'),
						event('e2'),
						event('old', { ends_at: 1 }),
						event('off', { status: 'canceled' }),
					]),
				),
		);
	vi.stubGlobal('fetch', fetchMock);
});

describe('getStatus', () => {
	it('never returns a token', async () => {
		const status = JSON.stringify(await caller().getStatus());
		expect(status).toContain('Grace Hopper');
		for (const secret of ['plain-', stored.accessToken, stored.refreshToken]) {
			expect(status).not.toContain(secret);
		}
	});

	it('lists events that can still be attended', async () => {
		expect((await caller().getStatus())?.events.map(({ id }) => id)).toEqual(['e1', 'e2']);
	});

	it('keeps the chosen event listed when MLH is down', async () => {
		Object.assign(stored, { eventId: 'e9', eventName: 'HackTX' });
		fetchMock.mockRejectedValue(new Error('down'));
		const status = await caller().getStatus();
		expect(status?.events).toEqual([{ id: 'e9', name: 'HackTX', startsAt: null }]);
		expect(status?.problem).toBe("MLH didn't respond.");
	});

	it('is null before anyone connects', async () => {
		stored = null;
		expect(await caller().getStatus()).toBeNull();
	});

	it('suggests questions until some are saved', async () => {
		expect((await caller().getStatus())?.questions).toMatchObject({ agreement: 'agree' });
		stored.questions = { agreement: 'other' };
		expect((await caller().getStatus())?.questions).toEqual({ agreement: 'other' });
	});
});

describe('save', () => {
	it('stores the settings with the event name from MLH', async () => {
		expect(await caller().save(settings)).toEqual({ saved: true, message: 'Saved.' });
		expect(savedSettings()).toEqual({
			enabled: true,
			eventId: 'e1',
			eventName: 'Event e1',
			scanAction: 'Check-in',
			questions: settings.questions,
		});
		expect(fetchMock.mock.calls.every(([url]) => !String(url).includes('participations'))).toBe(
			true,
		);
	});

	it.each([
		['an event', { eventId: null }, 'Choose an event'],
		['a scan', { scanAction: null }, 'Choose which scan'],
		['a sharing question', { questions: {} }, 'sharing'],
		['a checkbox as the sharing question', { questions: { agreement: 'name' } }, 'sharing'],
		['a question that still exists', { questions: { agreement: 'gone' } }, 'sharing'],
		['a scan that still exists', { scanAction: 'Dinner' }, 'Choose which scan'],
		['an event the organizer runs', { eventId: 'someone-elses' }, 'Choose an event'],
	])('cannot turn on without %s', async (_, change, message) => {
		const result = await caller().save({ ...settings, ...change });
		expect(result.saved).toBe(false);
		expect(result.message).toContain(message);
		expect(prisma.mlhConnection.update).not.toHaveBeenCalled();
	});

	it('can be saved unfinished while off', async () => {
		const unfinished = { ...settings, enabled: false, eventId: null, questions: {} };
		expect((await caller().save(unfinished)).saved).toBe(true);
	});

	it('can be turned off while MLH is down', async () => {
		Object.assign(stored, { eventId: 'e1', eventName: 'HackTX', enabled: true });
		fetchMock.mockRejectedValue(new Error('down'));
		expect((await caller().save({ ...settings, enabled: false })).saved).toBe(true);
		expect(savedSettings()).toMatchObject({ enabled: false, eventName: 'HackTX' });
	});

	it('asks before changing the event once people were sent', async () => {
		Object.assign(stored, { eventId: 'e2', eventName: 'Event e2' });
		vi.mocked(prisma.mlhSync.count).mockResolvedValue(12);
		expect((await caller().save(settings)).message).toContain('12');
		expect(prisma.mlhConnection.update).not.toHaveBeenCalled();

		expect((await caller().save({ ...settings, startAgain: true })).saved).toBe(true);
		expect(prisma.mlhSync.updateMany).toHaveBeenCalledWith({
			data: { sentAt: null, queuedAt: null, lastError: null },
		});
	});
});

it('disconnect revokes the token, forgets the account and who was sent', async () => {
	await caller().disconnect();
	expect(String(fetchMock.mock.calls[0][0])).toBe('https://api.mlh.com/v4/oauth/revoke');
	expect(fetchMock.mock.calls[0][1].body.get('token')).toBe('plain-access');
	expect(prisma.mlhConnection.deleteMany).toHaveBeenCalled();
	expect(prisma.mlhSync.updateMany).toHaveBeenCalledWith({
		data: { sentAt: null, queuedAt: null, lastError: null },
	});
});

it('disconnect works while MLH is down', async () => {
	fetchMock.mockRejectedValue(new Error('down'));
	await caller().disconnect();
	expect(prisma.mlhConnection.deleteMany).toHaveBeenCalled();
});

it('retry sends one refused person again', async () => {
	Object.assign(stored, { ...settings, eventName: 'Event e1' });
	vi.mocked(prisma.user.findUnique).mockResolvedValue({
		authUserId: 'ada',
		authUser: { email: 'ada@example.com', roles: ['HACKER'], verifiedEmail: true },
		application: { agree: true },
		scanCount: { 'Check-in': 1 },
		mlhSync: { sentAt: null, queuedAt: new Date(), lastError: null },
	} as any);
	await caller().retry('ada');
	expect(vi.mocked(prisma.mlhSync.updateMany).mock.calls[0][0]).toEqual({
		where: { userId: 'ada', sentAt: null },
		data: { queuedAt: expect.any(Date), lastError: null },
	});
	expect(fetchMock).toHaveBeenCalledTimes(1);
});
