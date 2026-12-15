import { guessQuestions, MLH_FIELDS } from '$lib/mlh';
import type { MlhField, MlhQuestions } from '$lib/mlh';
import {
	callMlhAs,
	disconnectMlh,
	getAccessToken,
	getOwed,
	MlhError,
	resetSent,
	retrySending,
	sendAllOwed,
} from '$lib/mlh-sync';
import { z } from 'zod';
import { prisma } from '../db';
import { authenticate } from '../middleware';
import { t } from '../t';
import { getSettings } from './settings';

type MlhEvent = { id: string; name: string; startsAt: Date | null };

/** The organizer's events on MLH that haven't ended or been canceled. */
async function getEvents(mlhUserId: string): Promise<MlhEvent[]> {
	const path = `/v4/users/${mlhUserId}/organized_events?limit=250`;
	const events: any[] = await callMlhAs(await getAccessToken(), path);
	return events
		.filter((event) => event.status !== 'canceled' && !(event.ends_at * 1000 < Date.now()))
		.map(({ id, name, starts_at }) => ({
			id,
			name,
			startsAt: starts_at ? new Date(starts_at * 1000) : null,
		}));
}

const settingsSchema = z.object({
	enabled: z.boolean(),
	eventId: z.string().nullable(),
	scanAction: z.string().nullable(),
	questions: z.record(z.enum(Object.keys(MLH_FIELDS) as [MlhField]), z.string()),
	startAgain: z.boolean(),
});

/** Returns what is missing before sync can be turned on, or null if nothing is. */
async function whatIsMissing(settings: z.infer<typeof settingsSchema>): Promise<string | null> {
	if (settings.eventId === null) return 'Choose an event to send check-ins to.';
	const { scanActions } = await getSettings();
	if (settings.scanAction === null || !scanActions.includes(settings.scanAction)) {
		return 'Choose which scan means someone checked in.';
	}
	const questions = await prisma.question.findMany();
	const agreement = questions.find(({ id }) => id === settings.questions.agreement);
	if (agreement?.type !== 'CHECKBOX') {
		return 'Choose the checkbox where hackers agree to sharing their details with MLH.';
	}
	return null;
}

export const mlhRouter = t.router({
	/**
	 * Returns the MLH connection, its settings and how sending is going, or
	 * null if nobody has connected. User must be an admin.
	 */
	getStatus: t.procedure.use(authenticate(['ADMIN'])).query(
		async (): Promise<{
			account: string;
			enabled: boolean;
			eventId: string | null;
			scanAction: string | null;
			questions: MlhQuestions;
			events: MlhEvent[];
			problem: string | null;
			sent: number;
			waiting: { email: string; reason: string | null }[];
			refused: { userId: string; email: string; reason: string | null }[];
		} | null> => {
			const connection = await prisma.mlhConnection.findUnique({ where: { id: 0 } });
			if (connection === null) return null;

			let events: MlhEvent[] = [];
			let problem: string | null = null;
			try {
				events = await getEvents(connection.mlhUserId);
			} catch (e) {
				if (!(e instanceof MlhError)) throw e;
				problem = e.message;
			}
			const { eventId, eventName } = connection;
			if (eventId !== null && !events.some(({ id }) => id === eventId)) {
				events.unshift({ id: eventId, name: eventName ?? eventId, startsAt: null });
			}

			const saved = connection.questions as MlhQuestions;
			const refused = await prisma.mlhSync.findMany({
				where: { sentAt: null, queuedAt: null, lastError: { not: null } },
				include: { user: { include: { authUser: true } } },
			});
			return {
				account: connection.mlhUserName,
				enabled: connection.enabled,
				eventId,
				scanAction: connection.scanAction,
				questions:
					Object.keys(saved).length > 0
						? saved
						: guessQuestions(await prisma.question.findMany({ orderBy: { order: 'asc' } })),
				events,
				problem,
				sent: await prisma.mlhSync.count({ where: { sentAt: { not: null } } }),
				waiting: (await getOwed(connection)).map((user) => ({
					email: user.authUser.email,
					reason: user.mlhSync?.lastError ?? null,
				})),
				refused: refused.map(({ userId, user, lastError }) => ({
					userId,
					email: user.authUser.email,
					reason: lastError,
				})),
			};
		},
	),

	/**
	 * Saves where check-ins are sent and what is sent with them. Sends
	 * nobody by itself. User must be an admin.
	 */
	save: t.procedure
		.use(authenticate(['ADMIN']))
		.input(settingsSchema)
		.mutation(async (req): Promise<{ saved: boolean; message: string }> => {
			const { startAgain, ...settings } = req.input;
			const refuse = (message: string) => ({ saved: false, message });
			const connection = await prisma.mlhConnection.findUniqueOrThrow({ where: { id: 0 } });

			const missing = settings.enabled ? await whatIsMissing(req.input) : null;
			if (missing !== null) return refuse(missing);

			const newEvent = settings.eventId !== connection.eventId;
			let eventName = connection.eventName;
			if (newEvent) {
				try {
					const events = settings.eventId ? await getEvents(connection.mlhUserId) : [];
					eventName = events.find(({ id }) => id === settings.eventId)?.name ?? null;
				} catch (e) {
					if (!(e instanceof MlhError)) throw e;
					return refuse(e.message);
				}
				if (settings.eventId !== null && eventName === null) {
					return refuse('Choose an event that your MLH account runs.');
				}
				const sent = await prisma.mlhSync.count({ where: { sentAt: { not: null } } });
				if (sent > 0 && !startAgain) {
					return refuse(
						`Check-ins already sent to ${connection.eventName}: ${sent}. To change the event, tick "Start again" and save.`,
					);
				}
				await resetSent();
			}
			await prisma.mlhConnection.update({ where: { id: 0 }, data: { ...settings, eventName } });
			return { saved: true, message: 'Saved.' };
		}),

	/**
	 * Sends people who checked in but haven't been sent, as many as MLH
	 * allows in a minute. User must be an admin.
	 */
	sendNow: t.procedure.use(authenticate(['ADMIN'])).mutation(async (): Promise<void> => {
		await sendAllOwed();
	}),

	/**
	 * Tries again to send someone MLH refused. User must be an admin.
	 */
	retry: t.procedure
		.use(authenticate(['ADMIN']))
		.input(z.string())
		.mutation(async (req): Promise<void> => {
			await retrySending(req.input);
		}),

	/**
	 * Forgets the MLH account, its settings and who was sent. Attendance
	 * already on MLH stays there. User must be an admin.
	 */
	disconnect: t.procedure.use(authenticate(['ADMIN'])).mutation(async (): Promise<void> => {
		await disconnectMlh();
	}),
});
