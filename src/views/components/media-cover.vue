<template>
	<div ref="rootEl" :class="['t-cover', `t-cover--${variant}`]" :style="styleObj">
		<slot />
		<div v-if="oversizedBytes !== null" class="t-cover__oversized">
			<span>{{ $t('option.compression.coverTooLarge') }}</span>
			<span v-if="oversizedBytes > 0" class="t-cover__size">{{ (oversizedBytes / 1048576).toFixed(1) }} MB</span>
			<button type="button" :disabled="loadingForced" @pointerdown.stop @click.stop.prevent="load(true)">
				{{ $t(loadingForced ? 'option.compression.coverLoading' : 'option.compression.loadCover') }}
			</button>
		</div>
	</div>
</template>

<script lang="ts" setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import imageApi, { CoverTooLargeError } from '@/api/image'
import { coverCompressionSignature } from '@/utils/cover-compression'

const props = withDefaults(
	defineProps<{
		file?: string
		coverKind?: 'manga' | 'chapter'
		coverId?: number
		coverVersion?: string
		seed?: number
		variant?: 'A' | 'B' | 'D'
		fit?: 'contain' | 'cover'
	}>(),
	{
		file: '',
		seed: 0,
		variant: 'A',
		fit: 'contain',
	}
)

const rootEl = ref<HTMLElement | null>(null)
const src = ref<string>('')
const oversizedBytes = ref<number | null>(null)
const loadingForced = ref(false)
let observer: IntersectionObserver | null = null
let requestController: AbortController | null = null
let loadSequence = 0

function cancelLoad() {
	loadSequence++
	requestController?.abort()
	requestController = null
	loadingForced.value = false
}

async function load(force = false) {
	cancelLoad()
	if (!props.file && !props.coverId) {
		src.value = ''
		return
	}

	const file = props.file
	const sequence = loadSequence
	const controller = new AbortController()
	requestController = controller
	loadingForced.value = force

	try {
		const options = {
			file,
			priority: 100,
			signal: controller.signal,
		}
		const nextSrc = props.coverKind
			? await imageApi.getCover({ ...options, kind: props.coverKind, id: props.coverId, version: props.coverVersion, force })
			: await imageApi.get(options)
		if (sequence === loadSequence && file === props.file) {
			if (force && !nextSrc) return
			src.value = nextSrc
			oversizedBytes.value = null
			observer?.disconnect()
			observer = null
		}
	} catch (error) {
		if (sequence !== loadSequence) return
		if (error instanceof CoverTooLargeError) {
			src.value = ''
			oversizedBytes.value = error.size
			observer?.disconnect()
			observer = null
		} else if (!(error instanceof Error) || error.name !== 'AbortError') {
			console.warn('封面加载失败', error)
		}
	} finally {
		if (requestController === controller) {
			requestController = null
			loadingForced.value = false
		}
	}
}

function startObserving() {
	if (!rootEl.value) return
	observer?.disconnect()
	observer = new IntersectionObserver((entries) => {
		for (const e of entries) {
			if (e.isIntersecting) {
				if (!src.value && oversizedBytes.value === null && !requestController) void load()
			} else if (!src.value) {
				cancelLoad()
			}
		}
	})
	observer.observe(rootEl.value)
}

onMounted(() => {
	startObserving()
})

onBeforeUnmount(() => {
	observer?.disconnect()
	observer = null
	cancelLoad()
})

watch(
	[() => props.file, () => props.coverKind, () => props.coverId, () => props.coverVersion],
	() => {
		cancelLoad()
		src.value = ''
		oversizedBytes.value = null
		startObserving()
	}
)

watch(coverCompressionSignature, () => {
	if (!props.coverKind) return
	oversizedBytes.value = null
	if (src.value) void load()
	else {
		cancelLoad()
		startObserving()
	}
})

const gradient = computed(() => {
	const n = Math.abs(Number(props.seed) || 0)
	const palette: [string, string][] = [
		['#FFB5A7', '#FEC89A'],
		['#A0C4FF', '#BDB2FF'],
		['#B9FBC0', '#A0E8AF'],
		['#FDCB82', '#F7B267'],
		['#CDB4DB', '#FFC8DD'],
		['#90DBF4', '#8EECF5'],
	]
	return palette[n % palette.length]
})

const styleObj = computed<Record<string, string>>(() => {
	if (src.value) return { backgroundImage: `url("${src.value}")`, backgroundSize: props.fit }
	return { backgroundImage: `linear-gradient(135deg, ${gradient.value[0]}, ${gradient.value[1]})`, backgroundSize: props.fit }
})
</script>

<style scoped>
.t-cover {
	position: relative;
	width: 100%;
	height: 100%;
	overflow: hidden;
	border-radius: inherit;
	background-size: contain;
	background-position: center;
	background-repeat: no-repeat;
}

.t-cover--A {
	background-color: #f3f4f6;
}

.t-cover--B {
	background-color: #f3f4f6;
}

.t-cover--D {
	background-color: var(--bg2);
}

.t-cover__oversized {
	position: absolute;
	inset: 0;
	z-index: 2;
	display: flex;
	flex-direction: column;
	align-items: center;
	justify-content: center;
	gap: 0.3rem;
	padding: 0.25rem;
	min-width: 0;
	color: #172033;
	text-align: center;
	font-size: 1.15rem;
	line-height: 1.3;
	overflow-wrap: anywhere;
}
.t-cover__size { font-variant-numeric: tabular-nums; }
.t-cover__oversized button {
	box-sizing: border-box;
	max-width: 100%;
	min-width: 0;
	border: 1px solid #475569;
	border-radius: 0.4rem;
	padding: 0.35rem 0.45rem;
	color: #fff;
	background: #334155;
	font: inherit;
	white-space: normal;
	overflow-wrap: anywhere;
	cursor: pointer;
}
.t-cover__oversized button:disabled { cursor: wait; }
.t-cover__oversized button:focus-visible { outline: 2px solid #172033; outline-offset: 2px; }
</style>
