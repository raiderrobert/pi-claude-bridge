export function lazy<T>(load: () => Promise<T>): () => Promise<T> {
	let pending: Promise<T> | undefined;
	return () => pending ??= load().catch((error) => {
		pending = undefined;
		throw error;
	});
}

export async function abortable<T>(loading: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return loading;
	let onAbort: () => void;
	const aborted = new Promise<never>((_, reject) => {
		onAbort = () => reject(signal.reason);
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
	});
	try { return await Promise.race([loading, aborted]); }
	finally { signal.removeEventListener("abort", onAbort!); }
}
