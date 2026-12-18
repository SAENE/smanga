import Axios from 'axios';
import {watch} from 'vue';
import {url, ajax} from '@/api';
import {Cookies} from '@/utils';
import useImageStore from '@/store/image';
import {userConfig} from '@/store';
import pinia from '@/store/pinia';
import { sessionStore } from '@/store/session';
import {
	createAbortError,
	isAbortError,
	RequestScheduler,
	type ScheduledTaskHandle,
} from '@/utils/request-scheduler';
import placeholder from '@/assets/s-blue-high.png';
import { coverCompression, coverCompressionSignature } from '@/utils/cover-compression';
import type { ReaderImageOptions, ReaderImageProfile } from '@/utils/reader-image-quality';

const img = Axios.create({
	baseURL: url + '/image',
	timeout: 15 * 1000,
	method: 'post',
	responseType: 'blob',
	params: {},
	headers: {
		'Content-Type': 'application/json; charset=UTF-8',
	},
	transformRequest: [
		(data, headers) => {
			headers['token'] = Cookies.getToken();
			const timestamp = new Date().getTime();
			data = data || {};
			data = Object.assign(data, {timestamp});
			return JSON.stringify(data);
		},
	],
	transformResponse: [
		function (data, _headers, status) {
			if (status && status >= 400) return data;
			data = data || {};
			return URL.createObjectURL(data);
		},
	],
});

const imageCache = useImageStore(pinia);

interface ImageGetOptions {
	file: string;
	profile?: ReaderImageProfile;
	width?: number;
	quality?: number;
	saveCache?: boolean;
	again?: boolean;
	priority?: number;
	signal?: AbortSignal;
}

interface CoverGetOptions extends Omit<ImageGetOptions, 'file' | 'profile'> {
	kind: 'manga' | 'chapter' | 'meta';
	id?: number | string;
	file?: string;
	version?: string;
	cacheOnly?: boolean;
	force?: boolean;
}

export class CoverTooLargeError extends Error {
	constructor(readonly size: number) {
		super('Cover exceeds the transfer size limit');
	}
}

interface ChapterImageRequest {
	page: number;
	chapterId: number;
	mangaId: number;
}

interface PendingImageRequest {
	file: string;
	saveCache: boolean;
	maxAttempts: number;
	priority: number;
	consumers: Set<symbol>;
	handle: ScheduledTaskHandle<string>;
}

const imageScheduler = new RequestScheduler(
	Number(userConfig.loadCoverConcurrency) || 1
);
const coverScheduler = new RequestScheduler(Number(userConfig.loadCoverConcurrency) || 3);
const pendingImages = new Map<string, PendingImageRequest>();
const oversizedCovers = new Map<string, number>();

watch(
	() => userConfig.loadCoverConcurrency,
	(concurrency) => {
		imageScheduler.setConcurrency(Number(concurrency));
		coverScheduler.setConcurrency(Number(concurrency) || 3);
	},
	{immediate: true}
);

watch([coverCompressionSignature, () => sessionStore.serverKey, () => sessionStore.token], () => {
	oversizedCovers.clear();
});

async function responseCoverSize(headers: Record<string, unknown>, data: unknown) {
	const declaredSize = Number(headers['x-cover-size']);
	if (Number.isSafeInteger(declaredSize) && declaredSize > 0) return declaredSize;
	try {
		const body = data instanceof Blob ? JSON.parse(await data.text()) : data;
		const size = Number(body?.size);
		if (Number.isSafeInteger(size) && size > 0) return size;
	} catch {
		// A proxy may replace the JSON error body.
	}
	return 0;
}

function waitForRetry(signal: AbortSignal, duration = 200) {
	return new Promise<void>((resolve, reject) => {
		if (signal.aborted) {
			reject(createAbortError());
			return;
		}

		const abort = () => {
			window.clearTimeout(timer);
			reject(createAbortError());
		};
		const timer = window.setTimeout(() => {
			signal.removeEventListener('abort', abort);
			resolve();
		}, duration);
		signal.addEventListener('abort', abort, {once: true});
	});
}

function consumeImageRequest(
	entry: PendingImageRequest,
	signal?: AbortSignal
): Promise<string> {
	if (signal?.aborted) return Promise.reject(createAbortError());

	const consumer = Symbol(entry.file);
	entry.consumers.add(consumer);

	return new Promise<string>((resolve, reject) => {
		let settled = false;

		const release = () => {
			entry.consumers.delete(consumer);
			if (entry.consumers.size === 0) {
				if (pendingImages.get(entry.file) === entry) {
					pendingImages.delete(entry.file);
				}
				entry.handle.cancel();
			}
		};
		const finish = (callback: (value: any) => void, value: any) => {
			if (settled) return;
			settled = true;
			signal?.removeEventListener('abort', abort);
			release();
			callback(value);
		};
		const abort = () => finish(reject, createAbortError());

		signal?.addEventListener('abort', abort, {once: true});
		entry.handle.promise.then(
			(value) => finish(resolve, value),
			(error) => finish(reject, error)
		);
	});
}

function getOrCreateImageRequest({
	file,
	key = file,
	coverUrl,
	oversizedKey,
	force = false,
	profile,
	width,
	quality,
	chapter,
	saveCache = true,
	again = true,
	priority = 0,
}: Omit<ImageGetOptions, 'signal'> & {
	key?: string; coverUrl?: string; oversizedKey?: string; force?: boolean; chapter?: ChapterImageRequest;
}) {
	const requestKey = force ? JSON.stringify(['forced-cover', key]) : key;
	const existing = pendingImages.get(requestKey);
	if (existing) {
		existing.saveCache ||= saveCache;
		existing.maxAttempts = Math.max(existing.maxAttempts, again ? 2 : 1);
		existing.priority = Math.max(existing.priority, Number(priority) || 0);
		existing.handle.promote(existing.priority);
		return existing;
	}

	let entry!: PendingImageRequest;
	const scheduler = coverUrl ? coverScheduler : imageScheduler;
	const handle = scheduler.schedule(
		async (signal) => {
			const cached = imageCache.get(key);
			if (cached) return cached;
			const oversized = oversizedKey && oversizedCovers.get(oversizedKey);
			if (!force && typeof oversized === 'number') throw new CoverTooLargeError(oversized);

			for (let attempt = 0; attempt < entry.maxAttempts; attempt++) {
				if (signal.aborted) throw createAbortError();

				try {
					const response = coverUrl
						? await img({url: coverUrl, signal})
						: await img({data: {file, profile, ...chapter, ...(profile === 'custom' && {width, quality})}, signal});
					if (signal.aborted) throw createAbortError();

					if (oversizedKey) {
						const shared = imageCache.get(key);
						oversizedCovers.delete(oversizedKey);
						if (shared) {
							URL.revokeObjectURL(response.data);
							return shared;
						}
					}
					if (entry.saveCache && response.headers['x-cover-cache'] !== 'stale') {
						imageCache.set(
							key,
							response.data,
							Number(userConfig.imageCacheLimit) || 0
						);
					}
					return response.data;
				} catch (error) {
					if (signal.aborted || Axios.isCancel(error) || isAbortError(error)) {
						throw createAbortError();
					}
					if (coverUrl && Axios.isAxiosError(error)) {
						const status = error.response?.status;
						if (status === 413 && oversizedKey) {
							const size = await responseCoverSize(error.response?.headers ?? {}, error.response?.data);
							if (signal.aborted) throw createAbortError();
							const shared = imageCache.get(key);
							if (shared) return shared;
							oversizedCovers.set(oversizedKey, size);
							throw new CoverTooLargeError(size);
						}
						if ([400, 401, 403, 404, 413].includes(status ?? 0)) break;
					}

					if (attempt + 1 < entry.maxAttempts) {
						await waitForRetry(signal);
					}
				}
			}

			return coverUrl ? '' : placeholder;
		},
		{priority}
	);

	entry = {
		file: requestKey,
		saveCache,
		maxAttempts: again ? 2 : 1,
		priority: Number(priority) || 0,
		consumers: new Set(),
		handle,
	};
	pendingImages.set(requestKey, entry);

	const cleanup = () => {
		if (pendingImages.get(requestKey) === entry) pendingImages.delete(requestKey);
	};
	handle.promise.then(cleanup, cleanup);

	return entry;
}

const imageApi = {
	async get({
		file,
		profile = 'original',
		width,
		quality,
		saveCache = true,
		again = true,
		priority = 0,
		signal,
	}: ImageGetOptions, chapter?: ChapterImageRequest): Promise<any> {
		if (!file) return false;
		if (signal?.aborted) throw createAbortError();

		const key = JSON.stringify(['image', file, profile, ...(profile === 'custom' ? [width ?? null, quality ?? null] : [])]);
		const cached = imageCache.get(key);
		if (cached) return cached;

		const entry = getOrCreateImageRequest({
			file,
			key,
			profile,
			width,
			quality,
			chapter,
			saveCache,
			again,
			priority,
		});
		return consumeImageRequest(entry, signal);
	},

	async getCover({kind, id, file = '', version, cacheOnly = false, force = false, signal, ...options}: CoverGetOptions): Promise<string> {
		const coverId = Number(id);
		if (!Number.isSafeInteger(coverId) || coverId <= 0) return this.get({file, signal, ...options});
		if (signal?.aborted) throw createAbortError();
		const signature = kind === 'meta' ? coverCompression.value?.maxCoverMB ?? 2 : coverCompressionSignature.value;
		const identity = ['cover', sessionStore.serverKey, sessionStore.userId, kind, coverId, file, version, signature];
		const oversizedKey = JSON.stringify(identity);
		const key = JSON.stringify([...identity, cacheOnly]);
		const cached = imageCache.get(key);
		if (cached) return cached;
		const oversized = oversizedCovers.get(oversizedKey);
		if (!force && oversized !== undefined) throw new CoverTooLargeError(oversized);
		const query = new URLSearchParams();
		if (cacheOnly) query.set('cacheOnly', '1');
		if (force) query.set('force', '1');
		const entry = getOrCreateImageRequest({
			file,
			key,
			coverUrl: `cover/${kind}/${coverId}${query.size ? '?' + query.toString() : ''}`,
			oversizedKey,
			force,
			...options,
			again: options.again ?? false,
		});
		return consumeImageRequest(entry, signal);
	},

	async get_from({file, origin, again = true}: any): Promise<any> {
		if (!file) return false;

		const cached = imageCache.get(file);
		if (cached) return cached;

		const [res, err] = await img({
			url: `${origin}/file`,
			data: {file},
			method: 'get',
			params: {file},
		})
			.then((response) => [response, null])
			.catch((error) => [null, error]);

		if (res) {
			imageCache.set(file, res.data, Number(userConfig.imageCacheLimit) || 0);
			return res.data;
		}

		if (err && again) {
			return this.get_from({file, origin, again: false});
		}

		return placeholder;
	},

	async chapter_img(
		file: string,
		page: number,
		chapterId: number,
		mangaId: number,
		options?: ReaderImageProfile | ReaderImageOptions,
		signal?: AbortSignal,
	) {
		if (!file) return false;
		if (options !== undefined) {
			const settings = typeof options === 'string' ? {profile: options} : options;
			return this.get({file, ...settings, signal}, {page, chapterId, mangaId});
		}
		const res = await img({data: {file, page, chapterId, mangaId}});
		return res.data;
	},

	async downloadOriginal(file: string) {
		if (!file) return;
		const { data: objectUrl } = await img({data: {file, profile: 'original'}});
		const link = document.createElement('a');
		link.href = objectUrl;
		link.download = file.split(/[\\/]/).pop() || 'smangaImage';
		link.click();
		window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
	},

	async upload({
		file,
		chapterId = '',
		mangaId = '',
		mediaId = '',
	}: {
		file: File;
		chapterId?: string;
		mangaId?: string;
		mediaId?: string;
	}) {
		const formData = new FormData();
		formData.append('image', file);
		formData.append('chapterId', chapterId);
		formData.append('mangaId', mangaId);
		formData.append('mediaId', mediaId);

		const res = ajax({
			url: 'image/upload',
			method: 'post',
			data: formData,
			headers: {
				'Content-Type': 'multipart/form-data',
			},
		});

		return (await res).data?.data?.filePath || '';
	},
};

export default imageApi;
