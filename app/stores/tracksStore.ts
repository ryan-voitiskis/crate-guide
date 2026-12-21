import { readonly, shallowReactive } from 'vue'
import { toast } from 'vue-sonner'
import type { WorkspaceOperationContext } from '~/repositories/library/contracts'
import { createEntityList, sortedInsertionIndex } from '~/utils/entityList'
import {
	compareCreatedAtDescIdDesc,
	sortCreatedAtDescIdDesc
} from '~/utils/supabaseOrdering'
import { type DecodeIssue, reportDecodeIssues } from '~/utils/supabaseRows'
import {
	TRACK_ENRICHMENT_BATCH_SIZE,
	type TrackEnrichmentBatchRequestEntry,
	createFailedTrackBatchResult
} from '~/utils/trackEnrichmentBatch'
import {
	ensureWorkbenchRuntime,
	getWorkbenchRuntime,
	getWorkbenchStorePinia
} from '~/utils/workbenchPinia'
import type { LibraryTrack, TrackCreateInput } from '~~/shared/types/library'
import type {
	TrackBatchUpdate,
	TrackBatchUpdateOutcome,
	TrackBatchUpdateResult,
	TrackUpdateInput
} from '~~/shared/types/trackUpdates'

type FetchContext = WorkspaceOperationContext & {
	generation: number
}

type MutationActivity = 'create' | 'update'

type MutationActivityToken = {
	context: FetchContext
	activity: MutationActivity
}

type LibraryFetchOptions = {
	fresh?: boolean
}

type TrackMutationProvenance = FetchContext & { revision: number } & (
		{ kind: 'create' | 'update'; row: LibraryTrack } | { kind: 'delete' }
	)

export type TrackUpdateOptions = {
	silent?: boolean
	expectedUpdatedAt?: string | null
	onConflict?: (current: LibraryTrack | null) => void
}

type ApplyTrackUpdateResult = {
	track: LibraryTrack | null
	error: string | null
	issues: DecodeIssue[]
	stale: boolean
}

type OptimisticBatchMutation = {
	id: string
	originalTrack: LibraryTrack
	optimisticTrack: LibraryTrack
	operationRevision: number
}

type TrackBatchStopReason =
	'account_replaced' | 'receipt_capacity' | 'prior_chunk_unknown'

export const useTracksStore = defineStore('tracks', () => {
	const pinia = getWorkbenchStorePinia()
	const runtime = getWorkbenchRuntime(pinia) ?? ensureWorkbenchRuntime(pinia!)

	const trackList = createEntityList<LibraryTrack>()
	const tracks = trackList.items
	const isLoadingTracks = ref(false)
	const isCreatingTrack = ref(false)
	const isUpdatingTrack = ref(false)
	let fetchPromise: Promise<boolean> | null = null
	let freshFetchPromise: Promise<boolean> | null = null
	let accountGeneration = 0
	let activeFetchContext: FetchContext | null = null
	let mutationRevision = 0
	const trackMutationProvenance = new Map<string, TrackMutationProvenance>()
	const manualTrackReadbacks = new Set<symbol>()
	// Removing a record cascades to every track, including ones not yet visible
	// in the store (in-flight creates, deletes and paginated reads).
	const removedRecordIds = new Set<string>()
	const pendingDeletes = shallowReactive(new Set<string>())
	const trackOperationRevisions = new Map<string, number>()
	const trackOperationQueues = new Map<string, Promise<void>>()
	const mutationActivityCounts: Record<MutationActivity, number> = {
		create: 0,
		update: 0
	}

	const tracksCount = computed(() => tracks.value.length)
	const hasTracks = computed(() => tracks.value.length > 0)
	const playableTracks = computed(() => tracks.value.filter((t) => t.playable))
	const tracksById = computed(
		() => new Map(tracks.value.map((track) => [track.id, track]))
	)
	const tracksByRecordId = computed(() => {
		const groupedTracks = new Map<string, LibraryTrack[]>()
		for (const track of tracks.value) {
			const recordTracks = groupedTracks.get(track.record_id) ?? []
			recordTracks.push(track)
			groupedTracks.set(track.record_id, recordTracks)
		}
		return groupedTracks
	})

	function isCurrentAccountContext(context: FetchContext): boolean {
		return (
			context.generation === accountGeneration && runtime.isCurrent(context)
		)
	}

	function isCurrentRecord(context: FetchContext, recordId: string): boolean {
		return isCurrentAccountContext(context) && !removedRecordIds.has(recordId)
	}

	function captureContext(generation: number): FetchContext | null {
		if (generation !== accountGeneration) return null
		const captured = runtime.capture()
		return { ...captured.context, generation }
	}

	function isCurrentFetchContext(context: FetchContext): boolean {
		return isCurrentAccountContext(context) && activeFetchContext === context
	}

	function repositoriesFor(context: FetchContext) {
		if (!isCurrentAccountContext(context)) return null
		const captured = runtime.capture()
		return runtime.isCurrent(context) ? captured.repositories : null
	}

	function setMutationActivity(
		activity: MutationActivity,
		isActive: boolean
	): void {
		if (activity === 'create') isCreatingTrack.value = isActive
		else isUpdatingTrack.value = isActive
	}

	function beginMutationActivity(
		context: FetchContext,
		activity: MutationActivity
	): MutationActivityToken {
		mutationActivityCounts[activity] += 1
		setMutationActivity(activity, true)
		return { context, activity }
	}

	function finishMutationActivity(token: MutationActivityToken): void {
		if (!isCurrentAccountContext(token.context)) return
		mutationActivityCounts[token.activity] = Math.max(
			0,
			mutationActivityCounts[token.activity] - 1
		)
		setMutationActivity(
			token.activity,
			mutationActivityCounts[token.activity] > 0
		)
	}

	async function resolveMutationContext(
		generation: number
	): Promise<FetchContext | null> {
		if (runtime.capture().descriptor.readOnly) return null
		return captureContext(generation)
	}

	async function confirmMutationContext(
		context: FetchContext,
		_suppressErrorToast = false
	): Promise<boolean> {
		return isCurrentAccountContext(context)
	}

	function nextMutationRevision(): number {
		mutationRevision += 1
		return mutationRevision
	}

	function recordCommittedTrackMutation(
		id: string,
		context: FetchContext,
		mutation:
			{ kind: 'create' | 'update'; row: LibraryTrack } | { kind: 'delete' }
	): void {
		trackMutationProvenance.set(id, {
			...context,
			...mutation,
			revision: nextMutationRevision()
		})
	}

	function insertTrack(track: LibraryTrack): void {
		trackList.insertAt(
			sortedInsertionIndex(
				trackList.current(),
				track,
				compareCreatedAtDescIdDesc
			),
			track
		)
	}

	function upsertTrack(track: LibraryTrack): void {
		const currentIndex = trackList.indexOf(track.id)
		if (currentIndex === -1) insertTrack(track)
		else trackList.replaceAt(currentIndex, track)
	}

	/** Restores `original` only while the optimistic row is still current. */
	function rollbackTrack(
		optimisticTrack: LibraryTrack,
		originalTrack: LibraryTrack
	): void {
		const currentIndex = trackList.indexOf(originalTrack.id)
		if (
			currentIndex !== -1 &&
			trackList.current()[currentIndex] === optimisticTrack
		) {
			trackList.replaceAt(currentIndex, originalTrack)
		}
	}

	function reconcileFetchedTracks(
		context: FetchContext,
		startingRevision: number,
		fetchedTracks: LibraryTrack[]
	): LibraryTrack[] {
		const reconciled = new Map(fetchedTracks.map((track) => [track.id, track]))
		const pendingCreates =
			manualTrackReadbacks.size > 0 || mutationActivityCounts.create > 0

		for (const [id, provenance] of trackMutationProvenance) {
			if (
				provenance.generation !== context.generation ||
				provenance.workspaceId !== context.workspaceId ||
				provenance.repositoryId !== context.repositoryId ||
				provenance.activationGeneration !== context.activationGeneration
			) {
				continue
			}

			if (provenance.revision > startingRevision) {
				if (provenance.kind === 'delete') reconciled.delete(id)
				else if (provenance.kind === 'update' || !reconciled.has(id)) {
					reconciled.set(id, provenance.row)
				}
			}

			// Lists run serially. Only a pending create can still return a
			// snapshot taken before a deletion.
			if (provenance.kind !== 'delete' || !pendingCreates)
				trackMutationProvenance.delete(id)
		}

		const rows = [...reconciled.values()]
		return sortCreatedAtDescIdDesc(
			removedRecordIds.size
				? rows.filter((track) => !removedRecordIds.has(track.record_id))
				: rows
		)
	}

	async function runSerializedTrackOperation<T>(
		context: FetchContext,
		id: string,
		staleResult: T,
		operation: () => Promise<T>
	): Promise<T> {
		const previous = trackOperationQueues.get(id) ?? Promise.resolve()
		const run = previous
			.catch(() => undefined)
			.then(async () => {
				if (!isCurrentAccountContext(context)) return staleResult
				return await operation()
			})
		const completion = run.then(
			() => undefined,
			() => undefined
		)
		trackOperationQueues.set(id, completion)
		try {
			return await run
		} finally {
			if (trackOperationQueues.get(id) === completion) {
				trackOperationQueues.delete(id)
			}
		}
	}

	async function runSerializedTrackBatchOperation<T>(
		context: FetchContext,
		ids: string[],
		staleResult: T,
		operation: () => Promise<T>
	): Promise<T> {
		const uniqueIds = [...new Set(ids)]
		const previousOperations = uniqueIds.map(
			(id) => trackOperationQueues.get(id) ?? Promise.resolve()
		)
		const run = Promise.all(
			previousOperations.map((previous) => previous.catch(() => undefined))
		).then(async () => {
			if (!isCurrentAccountContext(context)) return staleResult
			return await operation()
		})
		const completion = run.then(
			() => undefined,
			() => undefined
		)
		for (const id of uniqueIds) trackOperationQueues.set(id, completion)

		try {
			return await run
		} finally {
			for (const id of uniqueIds) {
				if (trackOperationQueues.get(id) === completion) {
					trackOperationQueues.delete(id)
				}
			}
		}
	}

	function getErrorMessage(error: unknown): string {
		if (error instanceof Error) return error.message
		if (typeof error === 'string') return error
		return 'Unknown error'
	}

	async function performFetchAllTracks(generation: number): Promise<boolean> {
		isLoadingTracks.value = true
		const context = captureContext(generation)
		try {
			if (!context) return false
			activeFetchContext = context
			const startingRevision = mutationRevision
			const repositories = repositoriesFor(context)
			if (!repositories) return false
			const outcome = await repositories.tracks.list(context)
			if (!isCurrentFetchContext(context)) return false
			if (outcome.status === 'stale') return false
			if (outcome.status !== 'success') {
				throw outcome.status === 'unavailable'
					? (outcome.error ?? new Error(outcome.reason))
					: new Error(outcome.reason)
			}
			if (
				!runtime.acceptRepositoryRevision(context, outcome.repositoryRevision)
			) {
				return false
			}
			reportDecodeIssues(outcome.issues, (message) => toast.warning(message))
			trackList.setAll(
				reconcileFetchedTracks(context, startingRevision, outcome.value)
			)
			return true
		} catch (error) {
			if (!context || !isCurrentFetchContext(context)) return false
			console.error('Failed to fetch tracks:', error)
			toast.error('Error fetching tracks.')
			return false
		} finally {
			const isCurrentOperation = context
				? isCurrentFetchContext(context)
				: generation === accountGeneration
			if (isCurrentOperation) isLoadingTracks.value = false
			if (activeFetchContext === context) activeFetchContext = null
		}
	}

	function fetchAllTracks(options: LibraryFetchOptions = {}): Promise<boolean> {
		if (options.fresh) {
			if (freshFetchPromise) return freshFetchPromise

			const generation = accountGeneration
			const priorFetch = fetchPromise
			const createdFreshPromise = (async () => {
				if (priorFetch) await priorFetch
				if (generation !== accountGeneration) return false
				return await (fetchPromise ?? fetchAllTracks())
			})().finally(() => {
				if (freshFetchPromise === createdFreshPromise) freshFetchPromise = null
			})
			freshFetchPromise = createdFreshPromise
			return createdFreshPromise
		}

		if (fetchPromise) return fetchPromise

		const createdPromise = performFetchAllTracks(accountGeneration).finally(
			() => {
				if (fetchPromise === createdPromise) fetchPromise = null
			}
		)
		fetchPromise = createdPromise
		return createdPromise
	}

	// Keep delete markers while any pending manual creation can return older rows.
	function beginManualTrackReadback() {
		const token = Symbol()
		manualTrackReadbacks.add(token)
		return () => manualTrackReadbacks.delete(token)
	}

	/** Merge a track insert or manual record import in one publication. */
	function mergeCreatedTracks(created: readonly LibraryTrack[]) {
		if (!created.length || runtime.capture().descriptor.readOnly) return
		const context = captureContext(accountGeneration)
		if (!context) return
		// A concurrent library refresh may already have exposed these rows to
		// edits or deletes. Do not replace those newer values with this read.
		const missing = created.filter(
			(track) =>
				!removedRecordIds.has(track.record_id) &&
				!trackList.get(track.id) &&
				!trackOperationRevisions.has(track.id) &&
				trackMutationProvenance.get(track.id)?.kind !== 'delete'
		)
		if (!missing.length) return
		trackList.batch(() => {
			for (const track of missing) {
				recordCommittedTrackMutation(track.id, context, {
					kind: 'create',
					row: track
				})
				insertTrack(track)
			}
		})
	}

	async function createTrack(
		trackData: TrackCreateInput
	): Promise<LibraryTrack | null> {
		const context = await resolveMutationContext(accountGeneration)
		if (!context || !isCurrentRecord(context, trackData.record_id)) return null
		const activity = beginMutationActivity(context, 'create')
		try {
			const repositories = repositoriesFor(context)
			if (!repositories) return null
			const outcome = await repositories.tracks.create(context, trackData)
			if (
				!isCurrentRecord(context, trackData.record_id) ||
				outcome.status === 'stale'
			) {
				return null
			}
			if (outcome.status !== 'success') {
				throw outcome.status === 'unavailable'
					? (outcome.error ?? new Error(outcome.reason))
					: new Error(outcome.reason)
			}
			if (
				!runtime.acceptRepositoryRevision(context, outcome.repositoryRevision)
			) {
				return null
			}
			reportDecodeIssues(outcome.issues, (message) => toast.warning(message))
			mergeCreatedTracks([outcome.value])
			const current = trackList.get(outcome.value.id)
			if (!current) return null
			toast.success('Track created successfully.')
			return current
		} catch (error) {
			if (!isCurrentRecord(context, trackData.record_id)) return null
			console.error('Failed to create track:', error)
			toast.error('Error creating track.')
			return null
		} finally {
			finishMutationActivity(activity)
		}
	}

	async function applyTrackUpdate(
		context: FetchContext,
		id: string,
		updates: TrackUpdateInput,
		options?: {
			suppressSuccessToast?: boolean
			suppressErrorToast?: boolean
			expectedUpdatedAt?: string | null
			onConflict?: TrackUpdateOptions['onConflict']
		}
	): Promise<ApplyTrackUpdateResult> {
		if (runtime.capture().descriptor.readOnly)
			return {
				track: null,
				error: 'Disabled in demo mode.',
				issues: [],
				stale: false
			}
		const staleResult: ApplyTrackUpdateResult = {
			track: null,
			error: null,
			issues: [],
			stale: true
		}
		return await runSerializedTrackOperation(
			context,
			id,
			staleResult,
			async () => {
				if (
					!(await confirmMutationContext(context, options?.suppressErrorToast))
				) {
					return { track: null, error: null, issues: [], stale: true }
				}
				const trackIndex = trackList.indexOf(id)
				if (trackIndex === -1) {
					if (!options?.suppressErrorToast) toast.error('Track not found.')
					return {
						track: null,
						error: 'Track not found.',
						issues: [],
						stale: false
					}
				}

				const originalTrack = trackList.current()[trackIndex]!
				if (Object.keys(updates).length === 0) {
					return { track: originalTrack, error: null, issues: [], stale: false }
				}
				const optimisticTrack = {
					...originalTrack,
					...updates
				} as LibraryTrack
				const operationRevision = nextMutationRevision()
				trackOperationRevisions.set(id, operationRevision)
				trackList.replaceAt(trackIndex, optimisticTrack)

				try {
					const repositories = repositoriesFor(context)
					if (!repositories) return staleResult
					const outcome = await repositories.tracks.update(context, {
						id,
						updates,
						expectedUpdatedAt: options?.expectedUpdatedAt
					})

					if (
						!isCurrentRecord(context, originalTrack.record_id) ||
						outcome.status === 'stale'
					)
						return staleResult
					if (
						outcome.status === 'conflict' &&
						outcome.reason === 'precondition-failed'
					) {
						if (trackOperationRevisions.get(id) !== operationRevision)
							return staleResult
						rollbackTrack(optimisticTrack, originalTrack)
						const refreshed = await fetchAllTracks({ fresh: true })
						if (
							!isCurrentRecord(context, originalTrack.record_id) ||
							trackOperationRevisions.get(id) !== operationRevision
						)
							return staleResult
						if (options?.onConflict) {
							options.onConflict(refreshed ? (trackList.get(id) ?? null) : null)
						} else if (!options?.suppressErrorToast) {
							toast.warning(
								'This track changed after you started editing. Review its latest values before saving again.'
							)
						}
						return {
							track: null,
							error: 'Track changed after editing began.',
							issues: [],
							stale: false
						}
					}
					if (outcome.status !== 'success') {
						throw outcome.status === 'unavailable'
							? (outcome.error ?? new Error(outcome.reason))
							: new Error(outcome.reason)
					}
					const ownsOperation =
						trackOperationRevisions.get(id) === operationRevision
					if (!ownsOperation) {
						return { track: null, error: null, issues: [], stale: true }
					}
					if (
						!runtime.acceptRepositoryRevision(
							context,
							outcome.repositoryRevision
						)
					) {
						return staleResult
					}
					recordCommittedTrackMutation(id, context, {
						kind: 'update',
						row: outcome.value
					})
					upsertTrack(outcome.value)
					if (!options?.suppressSuccessToast)
						toast.success('Track updated successfully.')
					return {
						track: outcome.value,
						error: null,
						issues: outcome.issues,
						stale: false
					}
				} catch (error) {
					if (!isCurrentRecord(context, originalTrack.record_id))
						return staleResult
					const ownsOperation =
						trackOperationRevisions.get(id) === operationRevision
					if (!ownsOperation) {
						return { track: null, error: null, issues: [], stale: true }
					}
					console.error('Failed to update track:', error)
					rollbackTrack(optimisticTrack, originalTrack)
					if (!options?.suppressErrorToast) toast.error('Error updating track.')
					return {
						track: null,
						error: getErrorMessage(error),
						issues: [],
						stale: false
					}
				} finally {
					if (trackOperationRevisions.get(id) === operationRevision) {
						trackOperationRevisions.delete(id)
					}
				}
			}
		)
	}

	async function updateTrack(
		id: string,
		updates: TrackUpdateInput,
		options?: TrackUpdateOptions
	): Promise<LibraryTrack | null> {
		const context = await resolveMutationContext(accountGeneration)
		if (!context) return null
		const activity = beginMutationActivity(context, 'update')

		try {
			const result = await applyTrackUpdate(context, id, updates, {
				suppressSuccessToast: options?.silent,
				suppressErrorToast: false,
				expectedUpdatedAt: options?.expectedUpdatedAt,
				onConflict: options?.onConflict
			})
			if (result.stale || !isCurrentAccountContext(context)) return null
			reportDecodeIssues(result.issues, (message) => toast.warning(message))
			return result.track
		} finally {
			finishMutationActivity(activity)
		}
	}

	function beginOptimisticBatchMutation(
		batchUpdate: TrackBatchUpdate
	): OptimisticBatchMutation | null {
		const trackIndex = trackList.indexOf(batchUpdate.id)
		if (trackIndex === -1) return null

		const originalTrack = trackList.current()[trackIndex]!
		const optimisticTrack = {
			...originalTrack,
			...batchUpdate.updates
		} as LibraryTrack
		const operationRevision = nextMutationRevision()
		trackOperationRevisions.set(batchUpdate.id, operationRevision)
		trackList.replaceAt(trackIndex, optimisticTrack)
		return {
			id: batchUpdate.id,
			originalTrack,
			optimisticTrack,
			operationRevision
		}
	}

	function rollbackOptimisticBatchMutation(
		mutation: OptimisticBatchMutation | null
	): void {
		if (
			!mutation ||
			trackOperationRevisions.get(mutation.id) !== mutation.operationRevision
		) {
			return
		}
		rollbackTrack(mutation.optimisticTrack, mutation.originalTrack)
	}

	function finishOptimisticBatchMutation(
		mutation: OptimisticBatchMutation | null
	): void {
		if (
			mutation &&
			trackOperationRevisions.get(mutation.id) === mutation.operationRevision
		) {
			trackOperationRevisions.delete(mutation.id)
		}
	}

	function reconcileBatchResult(
		context: FetchContext,
		mutation: OptimisticBatchMutation | null,
		result: TrackBatchUpdateResult
	): TrackBatchUpdateResult {
		if (result.success && removedRecordIds.has(result.track.record_id)) {
			return createFailedTrackBatchResult(
				result.id,
				'not_found',
				'not_found',
				result.operation
			)
		}
		if (!result.success) {
			rollbackOptimisticBatchMutation(mutation)
			return result
		}
		recordCommittedTrackMutation(result.id, context, {
			kind: 'update',
			row: result.track
		})
		upsertTrack(result.track)
		return result
	}

	async function updateTracksBatch(
		batchUpdates: TrackBatchUpdate[],
		options?: {
			onProgress?: (
				completed: number,
				total: number,
				result: TrackBatchUpdateResult
			) => void
		}
	): Promise<TrackBatchUpdateOutcome> {
		const context = await resolveMutationContext(accountGeneration)
		if (!context) {
			return {
				results: batchUpdates.map((batchUpdate) =>
					createFailedTrackBatchResult(
						batchUpdate.id,
						'unattempted',
						'account_replaced'
					)
				),
				cancelled: true,
				requiresReview: false
			}
		}
		const activity = beginMutationActivity(context, 'update')
		const orderedResults = new Array<TrackBatchUpdateResult | undefined>(
			batchUpdates.length
		)
		const decodeIssues: DecodeIssue[] = []
		let stopReason: TrackBatchStopReason | null = null
		let progressCount = 0
		let nextProgressOrdinal = 0

		const publishOrderedProgress = () => {
			while (nextProgressOrdinal < orderedResults.length) {
				const result = orderedResults[nextProgressOrdinal]
				if (!result) return
				nextProgressOrdinal += 1
				if (result.status === 'unattempted') continue
				progressCount += 1
				options?.onProgress?.(progressCount, batchUpdates.length, result)
			}
		}

		const idCounts = new Map<string, number>()
		for (const batchUpdate of batchUpdates) {
			idCounts.set(batchUpdate.id, (idCounts.get(batchUpdate.id) ?? 0) + 1)
		}
		const actionableEntries = batchUpdates
			.map((update, ordinal) => ({ ordinal, update }))
			.filter((entry) => {
				if ((idCounts.get(entry.update.id) ?? 0) === 1) return true
				orderedResults[entry.ordinal] = createFailedTrackBatchResult(
					entry.update.id,
					'invalid',
					'duplicate_track_id'
				)
				return false
			})

		// Keep the original track locks and optimistic writes through a split.
		// Each accepted response reconciles once, in the original input order.
		const persistChunk = async (
			entries: TrackEnrichmentBatchRequestEntry[]
		): Promise<TrackBatchStopReason | null> => {
			const pending = trackList.batch(
				() =>
					new Map(
						entries.map(({ update }) => [
							update.id,
							beginOptimisticBatchMutation(update)
						])
					)
			)

			const dispatch = async (
				part: TrackEnrichmentBatchRequestEntry[]
			): Promise<TrackBatchStopReason | null> => {
				const repositories = repositoriesFor(context)
				if (!repositories) return 'account_replaced'
				const outcome = await repositories.tracks.updateBatch(
					context,
					part.map(({ update }) => update)
				)
				if (!isCurrentAccountContext(context) || outcome.status === 'stale')
					return 'account_replaced'
				if (outcome.status === 'success') {
					if (
						!runtime.acceptRepositoryRevision(
							context,
							outcome.repositoryRevision
						)
					)
						return 'account_replaced'
					if (outcome.value === 'too-large' && part.length > 1) {
						const middle = Math.floor(part.length / 2)
						const stopped = await dispatch(part.slice(0, middle))
						return stopped ?? dispatch(part.slice(middle))
					}
					decodeIssues.push(...outcome.issues)
				}

				const results =
					outcome.status === 'success' && outcome.value !== 'too-large'
						? outcome.value
						: part.map(({ update }) =>
								createFailedTrackBatchResult(
									update.id,
									'unknown',
									'request_unknown'
								)
							)

				const stopped = trackList.batch((): TrackBatchStopReason | null => {
					let reason: TrackBatchStopReason | null = null
					for (const [index, { update, ordinal }] of part.entries()) {
						const mutation = pending.get(update.id) ?? null
						if (
							mutation &&
							trackOperationRevisions.get(update.id) !==
								mutation.operationRevision
						)
							return 'account_replaced'
						const response = results[index]
						const result =
							response?.id === update.id &&
							(!response.success || response.track?.id === update.id)
								? response
								: createFailedTrackBatchResult(
										update.id,
										'invalid',
										'invalid_response',
										response?.operation
									)
						orderedResults[ordinal] = reconcileBatchResult(
							context,
							mutation,
							result
						)
						finishOptimisticBatchMutation(mutation)
						pending.delete(update.id)
						if (result.status === 'unknown') reason = 'prior_chunk_unknown'
						if (result.issue?.code === 'receipt_capacity')
							reason = 'receipt_capacity'
					}
					return reason
				})
				publishOrderedProgress()
				return stopped
			}

			try {
				return await dispatch(entries)
			} finally {
				// A split can stop partway through, leaving the tail unattempted.
				if (pending.size && isCurrentAccountContext(context)) {
					trackList.batch(() => {
						for (const mutation of pending.values()) {
							rollbackOptimisticBatchMutation(mutation)
							finishOptimisticBatchMutation(mutation)
						}
					})
				}
			}
		}

		try {
			publishOrderedProgress()
			for (
				let start = 0;
				start < actionableEntries.length;
				start += TRACK_ENRICHMENT_BATCH_SIZE
			) {
				const entries = actionableEntries.slice(
					start,
					start + TRACK_ENRICHMENT_BATCH_SIZE
				)
				stopReason =
					await runSerializedTrackBatchOperation<TrackBatchStopReason | null>(
						context,
						entries.map((entry) => entry.update.id),
						'account_replaced',
						() => persistChunk(entries)
					)
				if (stopReason) break
			}

			if (stopReason) {
				for (const [ordinal, update] of batchUpdates.entries()) {
					orderedResults[ordinal] ??= createFailedTrackBatchResult(
						update.id,
						'unattempted',
						stopReason
					)
				}
				publishOrderedProgress()
			}
			const results = orderedResults as TrackBatchUpdateResult[]
			if (isCurrentAccountContext(context)) {
				reportDecodeIssues(decodeIssues, (message) => toast.warning(message))
				if (
					results.some(
						(result) =>
							result.status === 'unknown' ||
							result.status === 'stale' ||
							result.status === 'not_found' ||
							result.issue?.code === 'invalid_response'
					)
				)
					await fetchAllTracks({ fresh: true })
			}
			return {
				results,
				cancelled:
					stopReason === 'account_replaced' ||
					!isCurrentAccountContext(context),
				requiresReview: results.some(
					(result) => !result.success && result.status !== 'unattempted'
				)
			}
		} finally {
			finishMutationActivity(activity)
		}
	}

	async function deleteTrack(id: string): Promise<boolean> {
		const context = await resolveMutationContext(accountGeneration)
		if (!context) return false
		return await runSerializedTrackOperation(context, id, false, async () => {
			if (!(await confirmMutationContext(context))) return false
			const trackIndex = trackList.indexOf(id)
			if (trackIndex === -1) {
				toast.error('Track not found.')
				return false
			}
			const removedTrack = trackList.current()[trackIndex]!
			const operationRevision = nextMutationRevision()
			trackOperationRevisions.set(id, operationRevision)
			pendingDeletes.add(id)
			trackList.removeAt(trackIndex)
			try {
				const repositories = repositoriesFor(context)
				if (!repositories) return false
				const outcome = await repositories.tracks.delete(context, { id })
				if (
					!isCurrentRecord(context, removedTrack.record_id) ||
					outcome.status === 'stale' ||
					trackOperationRevisions.get(id) !== operationRevision
				) {
					return false
				}
				if (outcome.status !== 'success') {
					throw outcome.status === 'unavailable'
						? (outcome.error ?? new Error(outcome.reason))
						: new Error(outcome.reason)
				}
				if (
					!runtime.acceptRepositoryRevision(context, outcome.repositoryRevision)
				) {
					return false
				}
				recordCommittedTrackMutation(id, context, { kind: 'delete' })
				const committedIndex = trackList.indexOf(id)
				if (committedIndex !== -1) trackList.removeAt(committedIndex)
				toast.success('Track deleted successfully.')
				return true
			} catch (error) {
				if (
					!isCurrentRecord(context, removedTrack.record_id) ||
					trackOperationRevisions.get(id) !== operationRevision
				) {
					return false
				}
				console.error('Failed to delete track:', error)
				if (trackList.indexOf(id) === -1) insertTrack(removedTrack)
				toast.error('Error deleting track.')
				return false
			} finally {
				if (trackOperationRevisions.get(id) === operationRevision) {
					pendingDeletes.delete(id)
					trackOperationRevisions.delete(id)
				}
			}
		})
	}

	function getTrackById(id: string): LibraryTrack | undefined {
		return tracksById.value.get(id)
	}

	function getTracksByRecordId(recordId: string): LibraryTrack[] {
		return [...(tracksByRecordId.value.get(recordId) ?? [])]
	}

	function removeTracksByRecordId(recordId: string) {
		removedRecordIds.add(recordId)
		const remaining = trackList.current().filter((track) => {
			if (track.record_id !== recordId) return true
			trackMutationProvenance.delete(track.id)
			return false
		})
		if (remaining.length !== trackList.current().length)
			trackList.setAll(remaining)
	}

	// Clear tracks when user signs out
	function clearTracks() {
		accountGeneration += 1
		fetchPromise = null
		freshFetchPromise = null
		activeFetchContext = null
		mutationRevision = 0
		trackMutationProvenance.clear()
		manualTrackReadbacks.clear()
		removedRecordIds.clear()
		pendingDeletes.clear()
		trackOperationRevisions.clear()
		trackOperationQueues.clear()
		mutationActivityCounts.create = 0
		mutationActivityCounts.update = 0
		isLoadingTracks.value = false
		isCreatingTrack.value = false
		isUpdatingTrack.value = false
		trackList.setAll([])
	}

	return {
		tracks,
		isLoadingTracks,
		isCreatingTrack,
		isUpdatingTrack,
		tracksCount,
		hasTracks,
		playableTracks,
		fetchAllTracks,
		beginManualTrackReadback,
		mergeCreatedTracks,
		createTrack,
		updateTrack,
		updateTracksBatch,
		deleteTrack,
		pendingTrackDeletes: readonly(pendingDeletes),
		getTrackById,
		getTracksByRecordId,
		removeTracksByRecordId,
		clearTracks
	}
})
