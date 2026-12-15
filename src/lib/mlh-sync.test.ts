import { PrismaClientKnownRequestError } from '@prisma/client/runtime/library';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$lib/trpc/db');

import { encrypt, decrypt } from './mlh';
import {
	connectHacker,
	connectOrganizer,
	getAccessToken,
	hackerCard,
	sendAllOwed,
	syncScanToMlh,
} from './mlh-sync';
import { prisma } from './trpc/db';
import { router } from './trpc/router';

const fetchMock = vi.fn();
const reply = (status: number, body: unknown = {}) =>
	new Response(JSON.stringify(body), { status });
const requests = () =>
	fetchMock.mock.calls.map(([url, init]) => ({
		url: String(url),
		method: init?.method ?? 'GET',
		authorization: init?.headers?.Authorization,
		body:
			init?.body instanceof URLSearchParams
				? Object.fromEntries(init.body)
				: init?.body && JSON.parse(init.body),
	}));

const connection = (changes = {}) => ({
	id: 0,
	mlhUserId: 'organizer',
	mlhUserName: 'Grace Hopper',
	accessToken: encrypt('access'),
	refreshToken: encrypt('refresh'),
	expiresAt: new Date(Date.now() + 3_600_000),
	enabled: true,
	eventId: 'event-1',
	eventName: 'HackTX',
	scanAction: 'Check-in',
	questions: { agreement: 'agree', phone_number: 'phone' },
	...changes,
});
const hacker = (id: string, changes = {}) => ({
	authUserId: id,
	authUser: { id, email: `${id}@example.com`, roles: ['HACKER'], verifiedEmail: true },
	application: { agree: true },
	scanCount: { 'Check-in': 1 },
	mlhSync: null,
	...changes,
});
/** The last thing saved about someone. */
const saved = (id: string) => {
	const writes = vi
		.mocked(prisma.mlhSync.updateMany)
		.mock.calls.map(([args]) => args as any)
		.filter(({ where }) => where.userId === id);
	return writes.at(-1)?.data;
};

beforeEach(() => {
	vi.stubEnv('MLH_CLIENT_ID', 'client');
	vi.stubEnv('MLH_CLIENT_SECRET', 'secret');
	fetchMock.mockReset().mockImplementation(async () => reply(201));
	vi.stubGlobal('fetch', fetchMock);
	vi.spyOn(console, 'error').mockImplementation(() => undefined);
	vi.mocked(prisma.$transaction).mockImplementation(async (run: any) => run(prisma));
	setConnection();
});
function setConnection(changes = {}) {
	vi.mocked(prisma.mlhConnection.findUnique).mockResolvedValue(connection(changes) as any);
	vi.mocked(prisma.mlhConnection.findUniqueOrThrow).mockResolvedValue(connection(changes) as any);
}
const scanned = (user: unknown) => vi.mocked(prisma.user.findUnique).mockResolvedValue(user as any);
const waiting = (user: unknown) => vi.mocked(prisma.user.findFirst).mockResolvedValue(user as any);

describe('getAccessToken', () => {
	it('uses the stored token while it is valid', async () => {
		expect(await getAccessToken()).toBe('access');
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('locks the connection, refreshes an expired token and stores the new pair encrypted', async () => {
		setConnection({ expiresAt: new Date(Date.now() + 1000) });
		fetchMock.mockResolvedValue(
			reply(200, { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 7200 }),
		);
		expect(await getAccessToken()).toBe('access-2');
		expect(String(vi.mocked(prisma.$queryRaw).mock.calls[0][0])).toContain('FOR UPDATE');
		expect(requests()[0].body).toMatchObject({
			grant_type: 'refresh_token',
			refresh_token: 'refresh',
		});
		const { data } = vi.mocked(prisma.mlhConnection.update).mock.calls[0][0] as any;
		expect([decrypt(data.accessToken), decrypt(data.refreshToken)]).toEqual([
			'access-2',
			'refresh-2',
		]);
		expect(data.expiresAt.getTime()).toBeGreaterThan(Date.now() + 7_000_000);
	});

	it('asks to connect again when MLH no longer accepts the refresh token', async () => {
		setConnection({ expiresAt: new Date(0) });
		fetchMock.mockResolvedValue(reply(400, { error: 'invalid_grant' }));
		await expect(getAccessToken()).rejects.toThrow('Connect MLH again');
	});

	it('asks to connect again when the client secret changed', async () => {
		vi.stubEnv('MLH_CLIENT_SECRET', 'changed');
		await expect(getAccessToken()).rejects.toThrow('Connect MLH again');
	});
});

describe('a check-in scan', () => {
	it('sends the hacker to the chosen event', async () => {
		scanned(hacker('ada'));
		await syncScanToMlh('ada', 'Check-in');
		expect(requests()).toEqual([
			{
				url: 'https://api.mlh.com/v4/events/event-1/participations',
				method: 'POST',
				authorization: 'Bearer access',
				body: { email: 'ada@example.com' },
			},
		]);
		expect(saved('ada')).toEqual({ sentAt: expect.any(Date), queuedAt: null, lastError: null });
	});

	it.each([
		['sync is off', () => setConnection({ enabled: false })],
		['MLH is not set up', () => vi.stubEnv('MLH_CLIENT_ID', '')],
		['nobody connected', () => vi.mocked(prisma.mlhConnection.findUnique).mockResolvedValue(null)],
		['no event is chosen', () => setConnection({ eventId: null })],
		['the scan is for something else', () => setConnection({ scanAction: 'Lunch' })],
		['they did not agree', () => scanned(hacker('ada', { application: {} }))],
	])('sends nothing when %s', async (_, arrange) => {
		scanned(hacker('ada'));
		arrange();
		await syncScanToMlh('ada', 'Check-in');
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('then sends one person who was waiting', async () => {
		scanned(hacker('ada'));
		waiting(hacker('bob'));
		await syncScanToMlh('ada', 'Check-in');
		expect(requests().map(({ body }) => body.email)).toEqual([
			'ada@example.com',
			'bob@example.com',
		]);
	});

	it('stops after the first failure during an outage, without throwing', async () => {
		fetchMock.mockRejectedValue(new DOMException('timed out', 'TimeoutError'));
		scanned(hacker('ada'));
		waiting(hacker('bob'));
		await syncScanToMlh('ada', 'Check-in');
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(saved('ada')).toEqual({
			queuedAt: expect.any(Date),
			lastError: "MLH didn't respond.",
		});
	});

	it('never throws when the database fails', async () => {
		vi.mocked(prisma.mlhConnection.findUnique).mockRejectedValue(new Error('down'));
		await expect(syncScanToMlh('ada', 'Check-in')).resolves.toBeUndefined();
	});

	it('gives every MLH call a time limit', async () => {
		scanned(hacker('ada'));
		await syncScanToMlh('ada', 'Check-in');
		expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
	});

	it('keeps someone waiting in place when MLH is limiting requests', async () => {
		fetchMock.mockResolvedValue(reply(429, { message: 'Slow down' }));
		scanned(hacker('ada'));
		await syncScanToMlh('ada', 'Check-in');
		expect(saved('ada')).toEqual({ lastError: 'Slow down' });
	});

	it('takes someone MLH refuses out of the queue and carries on', async () => {
		fetchMock.mockResolvedValueOnce(reply(422, { message: 'Registration was canceled' }));
		scanned(hacker('ada'));
		waiting(hacker('bob'));
		await syncScanToMlh('ada', 'Check-in');
		expect(saved('ada')).toEqual({ queuedAt: null, lastError: 'Registration was canceled' });
		expect(saved('bob')).toMatchObject({ sentAt: expect.any(Date) });
	});

	it('tries once more without the phone number', async () => {
		fetchMock.mockResolvedValueOnce(reply(422, { message: 'Phone belongs to another account' }));
		scanned(hacker('ada', { application: { agree: true, phone: '+15125550100' } }));
		await syncScanToMlh('ada', 'Check-in');
		expect(requests().map(({ body }) => body.phone_number)).toEqual(['+15125550100', undefined]);
		expect(saved('ada')).toMatchObject({ sentAt: expect.any(Date) });
	});

	it('drops someone waiting who is no longer a hacker', async () => {
		scanned(hacker('ada'));
		waiting(hacker('bob', { authUser: { roles: ['MENTOR'], verifiedEmail: true } }));
		await syncScanToMlh('ada', 'Check-in');
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(saved('bob')).toEqual({ queuedAt: null });
	});

	it('never undoes a successful send that finished first', async () => {
		fetchMock.mockResolvedValue(reply(503));
		scanned(hacker('ada'));
		await syncScanToMlh('ada', 'Check-in');
		const write = vi.mocked(prisma.mlhSync.updateMany).mock.calls.at(-1)![0] as any;
		expect(write.where).toEqual({ userId: 'ada', sentAt: null });
	});
});

describe('Send now', () => {
	const owed = (...users: unknown[]) =>
		vi.mocked(prisma.user.findMany).mockResolvedValue(users as any);
	const emails = () => requests().map(({ body }) => body.email.split('@')[0]);
	const queued = (minutesAgo: number) => ({
		mlhSync: { sentAt: null, lastError: 'x', queuedAt: new Date(Date.now() - minutesAgo * 60_000) },
	});

	it('sends everyone owed, longest waiting first', async () => {
		owed(
			hacker('new'),
			hacker('b', queued(5)),
			hacker('a', queued(9)),
			hacker('no', { application: {} }),
		);
		await sendAllOwed();
		expect(emails()).toEqual(['a', 'b', 'new']);
	});

	it('gets past people MLH refuses or finds a conflict for', async () => {
		fetchMock.mockResolvedValueOnce(reply(422)).mockResolvedValueOnce(reply(409));
		owed(hacker('a'), hacker('b'), hacker('c'));
		await sendAllOwed();
		expect(saved('a')).toMatchObject({ queuedAt: null });
		expect(saved('b')).toMatchObject({ queuedAt: expect.any(Date) });
		expect(saved('c')).toMatchObject({ sentAt: expect.any(Date) });
	});

	it('stops at a problem everyone would hit', async () => {
		fetchMock.mockResolvedValue(reply(403, { message: 'Check-in is closed' }));
		owed(hacker('a'), hacker('b'));
		await sendAllOwed();
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it('sends no more than MLH allows in a minute', async () => {
		owed(...Array.from({ length: 40 }, (_, i) => hacker(`h${i}`)));
		await sendAllOwed();
		expect(fetchMock).toHaveBeenCalledTimes(30);
	});
});

it('connects an organizer, storing only encrypted tokens', async () => {
	fetchMock.mockResolvedValue(reply(200, { id: 'u1', first_name: 'Grace', last_name: 'Hopper' }));
	await connectOrganizer({ accessToken: 'a', refreshToken: 'r', expiresAt: new Date(1) });
	expect(requests()[0]).toMatchObject({
		url: 'https://api.mlh.com/v4/users/me',
		authorization: 'Bearer a',
	});
	const { create, update } = vi.mocked(prisma.mlhConnection.upsert).mock.calls[0][0] as any;
	expect(create).toMatchObject({ mlhUserId: 'u1', mlhUserName: 'Grace Hopper' });
	expect(update).toEqual(create);
	expect(decrypt(create.accessToken)).toBe('a');
	expect(decrypt(create.refreshToken)).toBe('r');
});

describe('the scan endpoint', () => {
	const scan = async () => {
		const authUser = { id: 'door', roles: ['ORGANIZER'] };
		vi.mocked(prisma.authSession.findUnique).mockResolvedValue({
			expiresAt: new Date(Date.now() + 30 * 86_400_000),
			authUser,
		} as any);
		vi.mocked(prisma.$transaction).mockImplementation(async (work: any) =>
			typeof work === 'function' ? work(prisma) : Promise.all(work),
		);
		vi.mocked(prisma.user.findUniqueOrThrow).mockResolvedValue({ scanCount: {} } as any);
		scanned(hacker('ada'));
		const caller = router.createCaller({ cookies: { get: () => 'session' } } as any);
		await caller.users.scan({ id: 'ada', action: 'Check-in' });
	};

	it('sends the check-in to MLH', async () => {
		await scan();
		expect(requests().map(({ body }) => body.email)).toEqual(['ada@example.com']);
	});

	it('still works while MLH is down', async () => {
		fetchMock.mockRejectedValue(new Error('down'));
		await scan();
		expect(prisma.scan.create).toHaveBeenCalled();
		expect(fetchMock).toHaveBeenCalled();
	});
});

describe('a hacker connecting their own account', () => {
	const applicant = (changes = {}) =>
		hacker('ada', {
			authUser: { id: 'ada', roles: ['HACKER'], verifiedEmail: true, status: 'APPLIED' },
			application: { agree: true, shirt: 'XXL', diet: 'Vegan' },
			...changes,
		});
	const questions = { agreement: 'agree', tshirt: 'shirt', dietary_preferences: 'diet' };
	const tokens = { accessToken: 'hers', refreshToken: null, expiresAt: new Date() };
	const me = (profile: unknown) => reply(200, { id: 'm1', email: 'Ada@MLH.example', profile });

	beforeEach(() => {
		setConnection({ questions });
		scanned(applicant());
	});

	it.each(['APPLIED', 'WAITLISTED', 'ACCEPTED', 'CONFIRMED'])(
		'is offered when %s',
		async (status) => {
			scanned(applicant({ authUser: { roles: ['HACKER'], verifiedEmail: true, status } }));
			expect(await hackerCard('ada')).toEqual({ connectedEmail: null, sent: false });
		},
	);

	it('says when their check-in was already sent, since connecting cannot move it', async () => {
		scanned(applicant({ mlhSync: { mlhEmail: null, sentAt: new Date() } }));
		expect(await hackerCard('ada')).toEqual({ connectedEmail: null, sent: true });
	});

	it('shows the account already connected', async () => {
		scanned(applicant({ mlhSync: { mlhEmail: 'ada@mlh.example' } }));
		expect(await hackerCard('ada')).toEqual({ connectedEmail: 'ada@mlh.example', sent: false });
	});

	it.each([
		['sync is off', () => setConnection({ enabled: false })],
		['they did not agree', () => scanned(applicant({ application: {} }))],
		[
			'they were rejected',
			() => scanned(applicant({ authUser: { roles: ['HACKER'], status: 'REJECTED' } })),
		],
		[
			'they are a judge',
			() => scanned(applicant({ authUser: { roles: ['JUDGE'], status: 'APPLIED' } })),
		],
	])('is neither offered nor possible when %s', async (_, arrange) => {
		arrange();
		expect(await hackerCard('ada')).toBeNull();
		expect(await connectHacker('ada', tokens)).toBe('failed');
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('saves the email and fills only blanks', async () => {
		fetchMock.mockResolvedValueOnce(me({ dietary_preferences: 'Halal' }));
		expect(await connectHacker('ada', tokens)).toBe('connected');
		expect(vi.mocked(prisma.mlhSync.upsert).mock.calls[0][0]).toEqual({
			where: { userId: 'ada' },
			create: { userId: 'ada', mlhEmail: 'ada@mlh.example' },
			update: { mlhEmail: 'ada@mlh.example' },
		});
		expect(requests()[1]).toEqual({
			url: 'https://api.mlh.com/v4/users/m1',
			method: 'PATCH',
			authorization: 'Bearer hers',
			body: {
				profile: { clothing_sizes: { tshirt: { preference: 'unisex', unisex_size: '2XL' } } },
			},
		});
	});

	it('changes nothing on a complete profile', async () => {
		fetchMock.mockResolvedValueOnce(
			me({ dietary_preferences: 'Halal', clothing_sizes: { tshirt: { unisex_size: 'S' } } }),
		);
		expect(await connectHacker('ada', tokens)).toBe('connected');
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it('refuses an account another hacker connected, without touching its profile', async () => {
		fetchMock.mockResolvedValueOnce(me(null));
		vi.mocked(prisma.mlhSync.upsert).mockRejectedValue(
			new PrismaClientKnownRequestError('taken', { code: 'P2002', clientVersion: '5' }),
		);
		expect(await connectHacker('ada', tokens)).toBe('taken');
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it('says so when only the profile could not be updated', async () => {
		fetchMock.mockResolvedValueOnce(me(null)).mockResolvedValueOnce(reply(422));
		expect(await connectHacker('ada', tokens)).toBe('partial');
	});

	it('fails when MLH does not share an email', async () => {
		fetchMock.mockResolvedValueOnce(reply(200, { id: 'm1' }));
		expect(await connectHacker('ada', tokens)).toBe('failed');
		expect(prisma.mlhSync.upsert).not.toHaveBeenCalled();
	});
});
