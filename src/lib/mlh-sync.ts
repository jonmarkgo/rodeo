import type { AuthUser, MlhConnection, MlhSync, User } from '@prisma/client';
import { PrismaClientKnownRequestError } from '@prisma/client/runtime/library';
import { attendeeBody, decrypt, encrypt, failure, hasAgreed, isOwed, profileBlanks } from './mlh';
import type { MlhQuestions } from './mlh';
import { prisma } from './trpc/db';

/**
 * Sends check-ins to MLH. This file is server-only: never expose a token
 * through tRPC or a page's data.
 */

const apiUrl = () => process.env.MLH_API_URL || 'https://api.mlh.com';

/** Whether this deployment has an MLH app. Everything MLH is hidden without one. */
export function isMlhConfigured(): boolean {
	return Boolean(process.env.MLH_CLIENT_ID && process.env.MLH_CLIENT_SECRET);
}

/** A failed MLH call. Status 0 means MLH didn't respond. The message is safe to show an organizer. */
export class MlhError extends Error {
	constructor(
		public status: number,
		message: string,
	) {
		super(message);
	}
}

const reconnect = () =>
	new MlhError(401, 'Connect MLH again: it no longer accepts this connection.');

/** Calls MLH and returns the parsed response. Throws an MlhError for anything but a 2xx. */
export async function callMlh(path: string, init: RequestInit = {}): Promise<any> {
	let response: Response;
	let body: any;
	try {
		// The time limit is here so that a slow MLH can't hold up the door
		response = await fetch(apiUrl() + path, { ...init, signal: AbortSignal.timeout(3000) });
		const text = await response.text();
		body = text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : null;
	} catch {
		throw new MlhError(0, "MLH didn't respond.");
	}
	if (!response.ok) {
		const message = typeof body?.message === 'string' ? body.message.slice(0, 300) : '';
		throw new MlhError(response.status, message || `MLH answered with error ${response.status}.`);
	}
	return body;
}

/** Calls MLH with someone's access token. */
export async function callMlhAs(
	accessToken: string,
	path: string,
	method = 'GET',
	body?: unknown,
): Promise<any> {
	return await callMlh(path, {
		method,
		headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
}

export type MlhTokens = { accessToken: string; refreshToken: string | null; expiresAt: Date };

/** Exchanges an authorization code or refresh token for new tokens. */
export async function requestTokens(params: Record<string, string>): Promise<MlhTokens> {
	const tokens = await callMlh('/v4/oauth/token', {
		method: 'POST',
		body: new URLSearchParams({
			client_id: process.env.MLH_CLIENT_ID ?? '',
			client_secret: process.env.MLH_CLIENT_SECRET ?? '',
			...params,
		}),
	});
	return {
		accessToken: tokens.access_token,
		refreshToken: tokens.refresh_token ?? null,
		expiresAt: new Date(Date.now() + tokens.expires_in * 1000),
	};
}

/** Returns the organizer's access token, refreshing it first if it is about to expire. */
export async function getAccessToken(): Promise<string> {
	return await prisma.$transaction(
		async (tx) => {
			// MLH replaces the refresh token when it is used, so only one request may refresh at a time
			await tx.$queryRaw`SELECT "id" FROM "MlhConnection" WHERE "id" = 0 FOR UPDATE`;
			const connection = await tx.mlhConnection.findUniqueOrThrow({ where: { id: 0 } });
			let accessToken: string, refreshToken: string;
			try {
				accessToken = decrypt(connection.accessToken);
				refreshToken = decrypt(connection.refreshToken);
			} catch {
				throw reconnect();
			}
			if (connection.expiresAt.getTime() > Date.now() + 60_000) return accessToken;

			let tokens: MlhTokens;
			try {
				tokens = await requestTokens({ grant_type: 'refresh_token', refresh_token: refreshToken });
			} catch (e) {
				throw e instanceof MlhError && [400, 401].includes(e.status) ? reconnect() : e;
			}
			await tx.mlhConnection.update({
				where: { id: 0 },
				data: {
					accessToken: encrypt(tokens.accessToken),
					refreshToken: encrypt(tokens.refreshToken ?? refreshToken),
					expiresAt: tokens.expiresAt,
				},
			});
			return tokens.accessToken;
		},
		{ timeout: 10_000 },
	);
}

/** Saves the MLH account that check-ins are sent through, replacing any other. */
export async function connectOrganizer(tokens: MlhTokens): Promise<void> {
	if (tokens.refreshToken === null) throw new MlhError(0, 'MLH did not allow offline access.');
	const me = await callMlhAs(tokens.accessToken, '/v4/users/me');
	const data = {
		mlhUserId: me.id,
		mlhUserName: [me.first_name, me.last_name].filter(Boolean).join(' '),
		accessToken: encrypt(tokens.accessToken),
		refreshToken: encrypt(tokens.refreshToken),
		expiresAt: tokens.expiresAt,
	};
	await prisma.mlhConnection.upsert({ where: { id: 0 }, create: data, update: data });
}

/** Returns the connection if check-ins should be sent, or null if sync is off or not finished. */
export async function getActiveConnection(): Promise<MlhConnection | null> {
	if (!isMlhConfigured()) return null;
	const connection = await prisma.mlhConnection.findUnique({ where: { id: 0 } });
	return connection?.enabled && connection.eventId && connection.scanAction ? connection : null;
}

type SyncUser = User & { authUser: AuthUser; mlhSync: MlhSync | null };
const withSync = { authUser: true, mlhSync: true };

async function queue(userIds: string[]): Promise<void> {
	const queuedAt = new Date();
	await prisma.mlhSync.createMany({
		data: userIds.map((userId) => ({ userId, queuedAt })),
		skipDuplicates: true,
	});
	await prisma.mlhSync.updateMany({
		where: { userId: { in: userIds }, queuedAt: null, sentAt: null },
		data: { queuedAt },
	});
}

async function addAttendee(user: SyncUser, connection: MlhConnection): Promise<void> {
	const { phone_number, ...body } = attendeeBody(user, connection.questions as MlhQuestions);
	const accessToken = await getAccessToken();
	const path = `/v4/events/${connection.eventId}/participations`;
	try {
		await callMlhAs(accessToken, path, 'POST', phone_number ? { ...body, phone_number } : body);
	} catch (e) {
		// MLH refuses a phone number that is on another account, which shouldn't cost them their check-in
		if (!(e instanceof MlhError && e.status === 422 && phone_number)) throw e;
		await callMlhAs(accessToken, path, 'POST', body);
	}
}

/**
 * Sends one queued person and saves the result. Returns whether it's worth
 * sending anyone else now.
 */
async function send(user: SyncUser, connection: MlhConnection): Promise<boolean> {
	const userId = user.authUserId;
	if (!isOwed(user, connection)) {
		await prisma.mlhSync.updateMany({ where: { userId }, data: { queuedAt: null } });
		return true;
	}
	try {
		await addAttendee(user, connection);
	} catch (e) {
		if (!(e instanceof MlhError)) throw e;
		const kind = failure(e.status);
		const queuedAt = { final: null, later: new Date(), limited: undefined }[kind];
		await prisma.mlhSync.updateMany({
			where: { userId, sentAt: null },
			data: { lastError: e.message, ...(queuedAt === undefined ? {} : { queuedAt }) },
		});
		return kind === 'final' || e.status === 409;
	}
	await prisma.mlhSync.updateMany({
		where: { userId },
		data: { sentAt: new Date(), queuedAt: null, lastError: null },
	});
	return true;
}

/**
 * Tells MLH about a check-in scan, then catches up on one person who was
 * waiting. Never throws: a problem with MLH must not stop the door.
 */
export async function syncScanToMlh(userId: string, action: string): Promise<void> {
	try {
		const connection = await getActiveConnection();
		if (connection?.scanAction !== action) return;
		const user = await prisma.user.findUnique({
			where: { authUserId: userId },
			include: withSync,
		});
		if (!user || !isOwed(user, connection)) return;
		await queue([userId]);
		if (!(await send(user, connection))) return;

		const next = await prisma.user.findFirst({
			where: { authUserId: { not: userId }, mlhSync: { queuedAt: { not: null } } },
			orderBy: { mlhSync: { queuedAt: 'asc' } },
			include: withSync,
		});
		if (next) await send(next, connection);
	} catch (e) {
		console.error('Could not send a check-in to MLH:', e instanceof Error ? e.message : e);
	}
}

/** Everyone who checked in and hasn't been sent, longest waiting first. */
export async function getOwed(
	connection: Pick<MlhConnection, 'scanAction' | 'questions'>,
): Promise<SyncUser[]> {
	if (connection.scanAction === null) return [];
	const users = await prisma.user.findMany({
		where: {
			scanCount: { path: [connection.scanAction], gt: 0 },
			OR: [{ mlhSync: null }, { mlhSync: { sentAt: null } }],
		},
		include: withSync,
	});
	const waitingSince = (user: SyncUser) =>
		user.mlhSync?.queuedAt?.getTime() ?? Number.MAX_SAFE_INTEGER;
	return users
		.filter((user) => isOwed(user, connection))
		.sort((a, b) => waitingSince(a) - waitingSince(b));
}

/** Sends as many people as MLH allows in a minute, stopping if MLH has a problem. */
export async function sendAllOwed(): Promise<void> {
	const connection = await getActiveConnection();
	if (!connection) return;
	const owed = await getOwed(connection);
	await queue(owed.map((user) => user.authUserId));
	const stopAt = Date.now() + 5000; // leaves time for a last slow call before the host gives up
	for (const user of owed.slice(0, 30)) {
		if (Date.now() > stopAt || !(await send(user, connection))) return;
	}
}

/** Sends someone MLH refused earlier. Does nothing if they were sent since. */
export async function retrySending(userId: string): Promise<void> {
	const connection = await getActiveConnection();
	if (!connection) return;
	await prisma.mlhSync.updateMany({
		where: { userId, sentAt: null },
		data: { queuedAt: new Date(), lastError: null },
	});
	const user = await prisma.user.findUnique({ where: { authUserId: userId }, include: withSync });
	if (user) await send(user, connection);
}

/** Forgets who was sent, so that everyone is owed again. Keeps connected MLH emails. */
export async function resetSent(): Promise<void> {
	await prisma.mlhSync.updateMany({ data: { sentAt: null, queuedAt: null, lastError: null } });
}

/** Disconnects the organizer's MLH account. */
export async function disconnectMlh(): Promise<void> {
	try {
		await callMlh('/v4/oauth/revoke', {
			method: 'POST',
			body: new URLSearchParams({
				client_id: process.env.MLH_CLIENT_ID ?? '',
				client_secret: process.env.MLH_CLIENT_SECRET ?? '',
				token: await getAccessToken(),
			}),
		});
	} catch (e) {
		console.error('Could not revoke the MLH token:', e instanceof Error ? e.message : e);
	}
	await prisma.mlhConnection.deleteMany();
	await resetSent();
}

/** Returns the user and connection if this person may connect their own MLH account. */
async function getConnectable(userId: string) {
	const connection = await getActiveConnection();
	const user = connection
		? await prisma.user.findUnique({ where: { authUserId: userId }, include: withSync })
		: null;
	const eligible =
		connection !== null &&
		user !== null &&
		user.authUser.roles.includes('HACKER') &&
		['APPLIED', 'WAITLISTED', 'ACCEPTED', 'CONFIRMED'].includes(user.authUser.status) &&
		hasAgreed(user.application, connection.questions as MlhQuestions);
	return eligible ? { connection, user } : null;
}

/** What the MLH card on a hacker's application shows, or null to hide it. */
export async function hackerCard(
	userId: string,
): Promise<{ connectedEmail: string | null; sent: boolean } | null> {
	const connectable = await getConnectable(userId);
	if (connectable === null) return null;
	const { mlhSync } = connectable.user;
	return { connectedEmail: mlhSync?.mlhEmail ?? null, sent: Boolean(mlhSync?.sentAt) };
}

/**
 * Links a hacker to their MLH account, so that their check-in goes to it,
 * and fills blanks in their MLH profile. Their token is never stored.
 *
 * Returns `taken` if another hacker linked that account, or `partial` if
 * only the profile couldn't be updated.
 */
export async function connectHacker(
	userId: string,
	{ accessToken }: MlhTokens,
): Promise<'connected' | 'partial' | 'taken' | 'failed'> {
	const connectable = await getConnectable(userId);
	if (connectable === null) return 'failed';
	const { connection, user } = connectable;

	const me = await callMlhAs(accessToken, '/v4/users/me');
	if (!me.email) return 'failed';
	const mlhEmail = me.email.toLowerCase();
	try {
		await prisma.mlhSync.upsert({
			where: { userId },
			create: { userId, mlhEmail },
			update: { mlhEmail },
		});
	} catch (e) {
		if (e instanceof PrismaClientKnownRequestError && e.code === 'P2002') return 'taken';
		throw e;
	}

	const questions = connection.questions as MlhQuestions;
	const profile = profileBlanks(me.profile ?? null, user.application, questions);
	if (Object.keys(profile).length === 0) return 'connected';
	try {
		await callMlhAs(accessToken, `/v4/users/${me.id}`, 'PATCH', { profile });
		return 'connected';
	} catch (e) {
		console.error('Could not update an MLH profile:', e instanceof Error ? e.message : e);
		return 'partial';
	}
}
