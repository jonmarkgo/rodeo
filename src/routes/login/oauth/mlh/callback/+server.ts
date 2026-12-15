import { authenticate } from '$lib/authenticate';
import { connectOrganizer, isMlhConfigured, requestTokens } from '$lib/mlh-sync';
import { error, redirect } from '@sveltejs/kit';
import type { RequestEvent } from '@sveltejs/kit';

/** Finishes connecting an MLH account, then returns to the page it started from. */
export async function GET(event: RequestEvent): Promise<Response> {
	if (!isMlhConfigured()) error(404);
	const started = event.cookies.get('mlh_oauth');
	event.cookies.delete('mlh_oauth', { path: '/' });
	if (started === undefined) redirect(303, '/?mlh=failed');

	const { state, codeVerifier } = JSON.parse(started);
	await authenticate(event.locals.session, ['ADMIN']);

	const params = event.url.searchParams;
	const code = params.get('code');
	let result = 'failed';
	if (params.get('state') === state && params.get('error') === 'access_denied') {
		result = 'denied';
	} else if (params.get('state') === state && code !== null) {
		try {
			const tokens = await requestTokens({
				grant_type: 'authorization_code',
				code,
				redirect_uri: `${event.url.origin}/login/oauth/mlh/callback`,
				code_verifier: codeVerifier,
			});
			await connectOrganizer(tokens);
			result = 'connected';
		} catch (e) {
			console.error('Could not connect MLH:', e instanceof Error ? e.message : e);
		}
	}
	redirect(303, `/admin/mlh?mlh=${result}`);
}
