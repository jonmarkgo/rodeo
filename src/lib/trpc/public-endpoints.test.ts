import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$lib/trpc/db');

import { prisma } from './db';
import { router } from './router';

// Everything here can be called by anyone on the internet without logging in.
// Only add an endpoint if that is what you want.
const PUBLIC = [
	'admissions.canApply',
	'announcements.getAll',
	'challenges.get',
	'challenges.getAll',
	'events.get',
	'events.getAll',
	'faq.get',
	'faq.getAll',
	'questions.get',
	'settings.getPublic',
	'sponsors.get',
	'sponsors.getAll',
	'sponsors.getSponsorWithImageValue',
	'sponsors.getSponsorsWithImageValues',
	'users.login',
	'users.logout',
	'users.register',
	'users.resetPassword',
	'users.sendPasswordResetEmail',
	'users.verifyEmail',
];

describe('tRPC endpoints', () => {
	const loggedOut = { cookies: { get: () => 'not-a-session' } } as any;
	beforeEach(() => {
		vi.mocked(prisma.authSession.findUnique).mockResolvedValue(null);
	});

	const endpoints = Object.keys(router._def.procedures).filter((path) => !PUBLIC.includes(path));

	it.each(endpoints)('%s requires login', async (path) => {
		const [group, name] = path.split('.');
		const call = (router.createCaller(loggedOut) as any)[group][name];
		await expect(call(undefined)).rejects.toThrow('Unauthorized');
	});

	it('only gives out links to QR code images', async () => {
		const session = { expiresAt: new Date(Date.now() + 30 * 86_400_000), authUser: { roles: [] } };
		vi.mocked(prisma.authSession.findUnique).mockResolvedValue(session as any);
		const caller = router.createCaller(loggedOut);
		await expect(caller.group.getImageUrl('user-id/resume-id')).rejects.toThrow('qr-code/');
		await expect(caller.pass.getPass({ group: 'A', prefix: 'user-id/' as any })).rejects.toThrow(
			'google-ticket.pass/',
		);
	});
});
