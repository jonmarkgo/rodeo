import { trpc } from '$lib/trpc/router';
import { error, type RequestEvent } from '@sveltejs/kit';

/**
 * Serves a QR code image from our S3 bucket, which the browser can't read
 * directly because of CORS. Takes a key rather than a URL so that it can't be
 * used to serve someone else's page from our domain.
 */
export const GET = async (event: RequestEvent) => {
	if (!event.locals.user) throw error(401, 'Unauthorized');

	const key = event.url.searchParams.get('key');
	if (!key?.startsWith('qr-code/')) throw error(400, 'Invalid image key');

	const imageUrl = await trpc(event).group.getImageUrl(key);
	const response = imageUrl === null ? null : await fetch(imageUrl);
	if (!response?.ok) throw error(404, 'Image not found');

	const contentType = response.headers.get('content-type') || 'image/png';
	if (!contentType.startsWith('image/')) throw error(404, 'Image not found');

	return new Response(await response.arrayBuffer(), {
		headers: {
			'Content-Type': contentType,
			'Cache-Control': 'private, max-age=3600',
		},
	});
};
