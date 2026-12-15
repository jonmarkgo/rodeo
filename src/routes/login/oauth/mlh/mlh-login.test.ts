import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$lib/trpc/db');
vi.mock('$lib/authenticate', () => ({ authenticate: vi.fn() }));
vi.mock('$lib/mlh-sync', async (original) => ({
	...(await original<typeof import('$lib/mlh-sync')>()),
	requestTokens: vi.fn(),
	connectOrganizer: vi.fn(),
	connectHacker: vi.fn(),
}));

import { authenticate } from '$lib/authenticate';
import { connectHacker, connectOrganizer, MlhError, requestTokens } from '$lib/mlh-sync';
import { POST } from './+server';
import { GET } from './callback/+server';

const jar = new Map<string, string>();
const event = (path: string) =>
	({
		url: new URL(path, 'https://rodeo.example'),
		locals: { session: {} },
		cookies: {
			get: (name: string) => jar.get(name),
			set: (name: string, value: string) => jar.set(name, value),
			delete: (name: string) => jar.delete(name),
		},
	}) as any;
/** Where a handler redirects to. */
const location = async (response: Promise<unknown>) =>
	await response.then(
		() => 'no redirect',
		(e) => e.location ?? Promise.reject(e),
	);
const tokens = { accessToken: 'a', refreshToken: 'r', expiresAt: new Date() };

beforeEach(() => {
	jar.clear();
	vi.resetAllMocks();
	vi.stubEnv('MLH_CLIENT_ID', 'client');
	vi.stubEnv('MLH_CLIENT_SECRET', 'secret');
	vi.spyOn(console, 'error').mockImplementation(() => undefined);
	vi.mocked(requestTokens).mockResolvedValue(tokens);
	vi.mocked(authenticate).mockResolvedValue({ id: 'admin' } as any);
});

describe('connecting an organizer', () => {
	const start = async () => new URL(await location(POST(event('/login/oauth/mlh'))));

	it('asks MLH for only what attendance needs', async () => {
		const url = await start();
		expect(url.origin + url.pathname).toBe('https://www.mlh.com/oauth/authorize');
		expect(url.searchParams.get('scope')).toBe(
			'public offline_access user:read:profile organizer:read:event organizer:write:participation',
		);
		expect(url.searchParams.get('redirect_uri')).toBe(
			'https://rodeo.example/login/oauth/mlh/callback',
		);
		expect(url.searchParams.get('code_challenge_method')).toBe('S256');
		expect(url.href).not.toContain('secret');
	});

	it('is for admins only, at both steps', async () => {
		const state = (await start()).searchParams.get('state');
		await location(GET(event(`/login/oauth/mlh/callback?code=c&state=${state}`)));
		const roles = vi.mocked(authenticate).mock.calls.map(([, allowed]) => allowed);
		expect(roles).toEqual([['ADMIN'], ['ADMIN']]);
	});

	it('saves the connection', async () => {
		const state = (await start()).searchParams.get('state');
		expect(await location(GET(event(`/login/oauth/mlh/callback?code=c&state=${state}`)))).toBe(
			'/admin/mlh?mlh=connected',
		);
		expect(requestTokens).toHaveBeenCalledWith({
			grant_type: 'authorization_code',
			code: 'c',
			redirect_uri: 'https://rodeo.example/login/oauth/mlh/callback',
			code_verifier: expect.any(String),
		});
		expect(connectOrganizer).toHaveBeenCalledWith(tokens);
		expect(jar.size).toBe(0);
	});

	it('refuses a reply it did not ask for', async () => {
		await start();
		expect(await location(GET(event('/login/oauth/mlh/callback?code=c&state=forged')))).toBe(
			'/admin/mlh?mlh=failed',
		);
		jar.clear();
		expect(await location(GET(event('/login/oauth/mlh/callback?code=c&state=x')))).toBe(
			'/?mlh=failed',
		);
		expect(requestTokens).not.toHaveBeenCalled();
	});

	it('reports a refusal and a failure', async () => {
		let state = (await start()).searchParams.get('state');
		expect(
			await location(GET(event(`/login/oauth/mlh/callback?error=access_denied&state=${state}`))),
		).toBe('/admin/mlh?mlh=denied');
		vi.mocked(requestTokens).mockRejectedValue(new MlhError(0, 'down'));
		state = (await start()).searchParams.get('state');
		expect(await location(GET(event(`/login/oauth/mlh/callback?code=c&state=${state}`)))).toBe(
			'/admin/mlh?mlh=failed',
		);
	});

	it('does not exist without an MLH app', async () => {
		vi.stubEnv('MLH_CLIENT_ID', '');
		await expect(POST(event('/login/oauth/mlh'))).rejects.toMatchObject({ status: 404 });
		await expect(GET(event('/login/oauth/mlh/callback'))).rejects.toMatchObject({ status: 404 });
	});
});

describe('connecting a hacker', () => {
	beforeEach(() => {
		vi.mocked(authenticate).mockResolvedValue({ id: 'ada' } as any);
		vi.mocked(connectHacker).mockResolvedValue('taken');
	});

	it('asks for their profile, with no lasting access and no organizer rights', async () => {
		const url = new URL(await location(POST(event('/login/oauth/mlh?as=hacker'))));
		expect(url.searchParams.get('scope')).toBe(
			'public user:read:profile user:read:email user:write:profile user:read:event_preferences user:write:event_preferences',
		);
	});

	it('connects them, never the organizer, and returns to their application', async () => {
		const url = new URL(await location(POST(event('/login/oauth/mlh?as=hacker'))));
		const state = url.searchParams.get('state');
		expect(await location(GET(event(`/login/oauth/mlh/callback?code=c&state=${state}`)))).toBe(
			'/apply?mlh=taken',
		);
		expect(connectHacker).toHaveBeenCalledWith('ada', tokens);
		expect(connectOrganizer).not.toHaveBeenCalled();
		const roles = vi.mocked(authenticate).mock.calls.map(([, allowed]) => allowed);
		expect(roles).toEqual([['HACKER'], ['HACKER']]);
	});

	it('is refused when someone else signed in to Rodeo meanwhile', async () => {
		const url = new URL(await location(POST(event('/login/oauth/mlh?as=hacker'))));
		const state = url.searchParams.get('state');
		vi.mocked(authenticate).mockResolvedValue({ id: 'bob' } as any);
		expect(await location(GET(event(`/login/oauth/mlh/callback?code=c&state=${state}`)))).toBe(
			'/apply?mlh=failed',
		);
		expect(requestTokens).not.toHaveBeenCalled();
		expect(connectHacker).not.toHaveBeenCalled();
	});
});
