import { authenticate } from '$lib/authenticate';
import { isMlhConfigured } from '$lib/mlh-sync';
import { error, redirect } from '@sveltejs/kit';
import type { RequestEvent } from '@sveltejs/kit';
import { CodeChallengeMethod, generateCodeVerifier, generateState, OAuth2Client } from 'arctic';

const SCOPES = {
	organizer: [
		'public',
		'offline_access',
		'user:read:profile',
		'organizer:read:event',
		'organizer:write:participation',
	],
	hacker: [
		'public',
		'user:read:profile',
		'user:read:email',
		'user:write:profile',
		'user:read:event_preferences',
		'user:write:event_preferences',
	],
};

/**
 * Sends someone to MLH to connect an account: an admin, for the account
 * that check-ins are sent through, or a hacker (`?as=hacker`), for their own.
 */
export async function POST(event: RequestEvent): Promise<Response> {
	if (!isMlhConfigured()) error(404);
	const as = event.url.searchParams.get('as') === 'hacker' ? 'hacker' : 'organizer';
	const user = await authenticate(event.locals.session, as === 'hacker' ? ['HACKER'] : ['ADMIN']);

	const state = generateState();
	const codeVerifier = generateCodeVerifier();
	event.cookies.set('mlh_oauth', JSON.stringify({ as, userId: user.id, state, codeVerifier }), {
		path: '/',
		httpOnly: true,
		maxAge: 60 * 10,
		sameSite: 'lax',
		secure: import.meta.env.PROD,
	});
	const redirectUri = `${event.url.origin}/login/oauth/mlh/callback`;
	const client = new OAuth2Client(process.env.MLH_CLIENT_ID ?? '', null, redirectUri);
	const url = client.createAuthorizationURLWithPKCE(
		`${process.env.MLH_WEB_URL || 'https://www.mlh.com'}/oauth/authorize`,
		state,
		CodeChallengeMethod.S256,
		codeVerifier,
		SCOPES[as],
	);
	redirect(303, url.toString());
}
