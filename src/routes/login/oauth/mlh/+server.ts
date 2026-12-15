import { authenticate } from '$lib/authenticate';
import { isMlhConfigured } from '$lib/mlh-sync';
import { error, redirect } from '@sveltejs/kit';
import type { RequestEvent } from '@sveltejs/kit';
import { CodeChallengeMethod, generateCodeVerifier, generateState, OAuth2Client } from 'arctic';

const ORGANIZER_SCOPES = [
	'public',
	'offline_access',
	'user:read:profile',
	'organizer:read:event',
	'organizer:write:participation',
];

/** Sends an admin to MLH to connect the account that check-ins are sent through. */
export async function POST(event: RequestEvent): Promise<Response> {
	if (!isMlhConfigured()) error(404);
	await authenticate(event.locals.session, ['ADMIN']);

	const state = generateState();
	const codeVerifier = generateCodeVerifier();
	event.cookies.set('mlh_oauth', JSON.stringify({ state, codeVerifier }), {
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
		ORGANIZER_SCOPES,
	);
	redirect(303, url.toString());
}
