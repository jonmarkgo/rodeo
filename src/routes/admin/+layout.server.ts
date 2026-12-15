import { isMlhConfigured } from '$lib/mlh-sync';

export const load = async () => {
	return { showMlh: isMlhConfigured() };
};
