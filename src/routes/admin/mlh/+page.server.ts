import { authenticate } from '$lib/authenticate';
import { MLH_FIELDS } from '$lib/mlh';
import type { MlhField } from '$lib/mlh';
import { isMlhConfigured } from '$lib/mlh-sync';
import { trpc } from '$lib/trpc/router';
import { error, fail } from '@sveltejs/kit';

const RESULTS: Record<string, string> = {
	connected: 'Connected to MLH.',
	denied: 'MLH was not connected because access was declined.',
	failed: 'Could not connect to MLH. Please try again.',
};

export const load = async (event) => {
	await authenticate(event.locals.session, ['ADMIN']);
	if (!isMlhConfigured()) error(404);
	const questions = await trpc(event).questions.get();
	return {
		status: await trpc(event).mlh.getStatus(),
		scanActions: (await trpc(event).settings.getPublic()).scanActions,
		fields: Object.entries(MLH_FIELDS).map(([name, label]) => ({
			name: name as MlhField,
			label,
			// Agreeing has to be a checkbox. Everything else has to be something we can send as text.
			questions: questions
				.filter(({ type }) => (name === 'agreement') === (type === 'CHECKBOX') && type !== 'FILE')
				.map(({ id, label }) => ({ id, label })),
		})),
		result: RESULTS[event.url.searchParams.get('mlh') ?? ''] ?? null,
	};
};

export const actions = {
	save: async (event) => {
		const formData = await event.request.formData();
		const chosen = (name: string) => (formData.get(name) as string) || null;
		const questions = Object.keys(MLH_FIELDS)
			.map((name) => [name, chosen(name)])
			.filter(([, id]) => id !== null);
		const { saved, message } = await trpc(event).mlh.save({
			enabled: formData.get('enabled') === 'on',
			eventId: chosen('eventId'),
			scanAction: chosen('scanAction'),
			questions: Object.fromEntries(questions),
			startAgain: formData.get('startAgain') === 'on',
		});
		return saved ? { message } : fail(400, { message });
	},

	sendNow: async (event) => {
		await trpc(event).mlh.sendNow();
		return { message: null };
	},

	retry: async (event) => {
		const formData = await event.request.formData();
		await trpc(event).mlh.retry(formData.get('userId') as string);
		return { message: null };
	},

	disconnect: async (event) => {
		await trpc(event).mlh.disconnect();
		return { message: 'Disconnected from MLH.' };
	},
};
