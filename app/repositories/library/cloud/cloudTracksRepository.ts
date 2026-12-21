import { sortCreatedAtDescIdDesc } from '~/utils/supabaseOrdering'
import { fetchAllSupabasePages } from '~/utils/supabasePagination'
import type { DecodeIssue } from '~/utils/supabaseRows'
import {
	createFailedTrackBatchResult,
	createTrackEnrichmentBatchRequest,
	decodeTrackEnrichmentBatchResponse
} from '~/utils/trackEnrichmentBatch'
import type { TrackAudioFeatures } from '~~/shared/types/audioFeatures'
import type { BeatportTrackData } from '~~/shared/types/beatport'
import type { Database, Json } from '~~/shared/types/database'
import type { DiscogsArtistDb } from '~~/shared/types/discogs'
import type {
	LibraryTrack,
	LibraryTrackUpdateInput,
	TrackCreateInput
} from '~~/shared/types/library'
import type { TrackBatchUpdateResult } from '~~/shared/types/trackUpdates'
import { decodeLibraryTrackRow } from '../codecs/supabaseLibraryCodecs'
import type { TracksRepository } from '../contracts'
import type { CloudRepositoryState } from './cloudRepositoryState'

function serializeTrackArtists(
	artists: DiscogsArtistDb[]
): Database['public']['Tables']['tracks']['Insert']['artists'] {
	return artists.map((artist) => ({
		discogs_id: artist.discogs_id,
		name: artist.name,
		role: artist.role
	}))
}

function serializeBeatportData(
	beatportData: LibraryTrack['beatport_data']
): Database['public']['Tables']['tracks']['Insert']['beatport_data'] {
	if (!beatportData) return null
	if ('notFound' in beatportData && beatportData.notFound) {
		return {
			searched: beatportData.searched,
			notFound: beatportData.notFound,
			searchedAt: beatportData.searchedAt
		}
	}
	const trackData = beatportData as BeatportTrackData
	return {
		accessed: trackData.accessed,
		url: trackData.url,
		genre: trackData.genre,
		bpm: trackData.bpm,
		key: trackData.key,
		img: trackData.img
	}
}

function serializeAudioFeatures(
	audioFeatures: TrackAudioFeatures | null | undefined
): Json | null | undefined {
	return audioFeatures === undefined
		? undefined
		: (audioFeatures as unknown as Json | null)
}

function toTrackInsertPayload(
	track: TrackCreateInput,
	userId: string
): Database['public']['Tables']['tracks']['Insert'] {
	return {
		...track,
		user_id: userId,
		artists: serializeTrackArtists(track.artists),
		extraartists: serializeTrackArtists(track.extraartists),
		genres: [...track.genres],
		beatport_data: serializeBeatportData(track.beatport_data),
		audio_features: serializeAudioFeatures(track.audio_features)
	}
}

function toTrackUpdatePayload(
	updates: LibraryTrackUpdateInput
): Database['public']['Tables']['tracks']['Update'] {
	return {
		...updates,
		artists: updates.artists
			? serializeTrackArtists(updates.artists)
			: undefined,
		extraartists: updates.extraartists
			? serializeTrackArtists(updates.extraartists)
			: undefined,
		genres: updates.genres ? [...updates.genres] : undefined,
		beatport_data:
			updates.beatport_data === undefined
				? undefined
				: serializeBeatportData(updates.beatport_data),
		audio_features: serializeAudioFeatures(updates.audio_features)
	}
}

function isBatchSizeRejection(error: unknown): boolean {
	// This RPC rejection precedes all writes, including the receipt.
	// Other 22023 errors (e.g. an operation identity mismatch) are not safe to split.
	return (
		error !== null &&
		typeof error === 'object' &&
		'code' in error &&
		error.code === '22023' &&
		'message' in error &&
		error.message === 'Enrichment batch exceeds its request bounds.'
	)
}

function isCapacityError(error: unknown): boolean {
	return Boolean(
		error &&
		typeof error === 'object' &&
		'code' in error &&
		error.code === '54000'
	)
}

export function fetchCloudTrackRows(
	state: CloudRepositoryState,
	userId: string,
	recordId?: string
) {
	return fetchAllSupabasePages(async (cursor, pageSize) => {
		let query = state.dependencies.supabase
			.from('tracks')
			.select('*')
			.eq('user_id', userId)
			.order('id', { ascending: false })
		if (recordId !== undefined) query = query.eq('record_id', recordId)
		if (cursor !== null) query = query.lt('id', cursor)
		return await query.limit(pageSize)
	})
}

export function createCloudTracksRepository(
	state: CloudRepositoryState
): TracksRepository {
	const { dependencies } = state

	return {
		async list(context) {
			const captured = await state.capture(context)
			if (!state.isLease(captured)) return captured
			try {
				const rows = await fetchCloudTrackRows(state, captured.userId)
				if (!(await state.isCurrent(captured))) return { status: 'stale' }
				if (rows.some((row) => row.user_id !== captured.userId)) {
					return { status: 'conflict', reason: 'integrity' }
				}
				const decoded = rows.map(decodeLibraryTrackRow)
				return state.complete(
					captured,
					sortCreatedAtDescIdDesc(decoded.map((item) => item.row)),
					{ issues: decoded.flatMap((item) => item.issues) }
				)
			} catch (error) {
				return (await state.isCurrent(captured))
					? state.transportFailure(error)
					: { status: 'stale' }
			}
		},
		async create(context, input) {
			const captured = await state.capture(context)
			if (!state.isLease(captured)) return captured
			try {
				const { data, error } = await dependencies.supabase
					.from('tracks')
					.insert(toTrackInsertPayload(input, captured.userId))
					.select()
					.single()
				if (!(await state.isCurrent(captured))) return { status: 'stale' }
				if (error) return state.transportFailure(error)
				if (!data || data.user_id !== captured.userId) {
					return { status: 'conflict', reason: 'integrity' }
				}
				const decoded = decodeLibraryTrackRow(data)
				return state.complete(captured, decoded.row, {
					issues: decoded.issues,
					mutated: true
				})
			} catch (error) {
				return (await state.isCurrent(captured))
					? state.transportFailure(error)
					: { status: 'stale' }
			}
		},

		async update(context, { id, updates, expectedUpdatedAt }) {
			const captured = await state.capture(context)
			if (!state.isLease(captured)) return captured
			try {
				let query = dependencies.supabase
					.from('tracks')
					.update(toTrackUpdatePayload(updates))
					.eq('id', id)
					.eq('user_id', captured.userId)
				if (expectedUpdatedAt !== undefined) {
					query =
						expectedUpdatedAt === null
							? query.is('updated_at', null)
							: query.eq('updated_at', expectedUpdatedAt)
				}
				const selected = query.select()
				const { data, error } =
					expectedUpdatedAt === undefined
						? await selected.single()
						: await selected.maybeSingle()
				if (!(await state.isCurrent(captured))) return { status: 'stale' }
				if (error) return state.transportFailure(error)
				if (!data && expectedUpdatedAt !== undefined) {
					return { status: 'conflict', reason: 'precondition-failed' }
				}
				if (!data || data.id !== id || data.user_id !== captured.userId) {
					return { status: 'conflict', reason: 'integrity' }
				}
				const decoded = decodeLibraryTrackRow(data)
				return state.complete(captured, decoded.row, {
					issues: decoded.issues,
					mutated: true
				})
			} catch (error) {
				return (await state.isCurrent(captured))
					? state.transportFailure(error)
					: { status: 'stale' }
			}
		},

		async updateBatch(context, updates) {
			const captured = await state.capture(context)
			if (!state.isLease(captured)) return captured
			try {
				const request = await createTrackEnrichmentBatchRequest(
					updates.map((update, ordinal) => ({ update, ordinal }))
				)
				const rejectChunk = (
					code: 'receipt_capacity' | 'request_unknown' | 'item_too_large'
				) =>
					state.complete(
						captured,
						request.items.map((item) =>
							createFailedTrackBatchResult(
								item.track_id,
								code === 'request_unknown' ? 'unknown' : 'invalid',
								code,
								{
									operationId: request.operationId,
									ordinal: item.ordinal,
									requestHash: item.request_hash
								}
							)
						)
					)

				// A lost or malformed response might already have committed. Replay the
				// exact same request once, never a new identity or smaller requests.
				let response:
					ReturnType<typeof decodeTrackEnrichmentBatchResponse> | undefined
				for (let attempt = 0; attempt < 2; attempt++) {
					if (!state.isCurrent(captured)) return { status: 'stale' }
					try {
						const { data, error } = await dependencies.supabase.rpc(
							'persist_track_enrichment_batch',
							{
								p_operation_id: request.operationId,
								p_operation_hash: request.operationHash,
								p_items: request.items as unknown as Json
							}
						)
						if (!state.isCurrent(captured)) return { status: 'stale' }
						if (error) throw error
						response = decodeTrackEnrichmentBatchResponse(data, request)
						break
					} catch (error) {
						if (isCapacityError(error)) return rejectChunk('receipt_capacity')
						// Bounds are checked before receipt lookup. A replay rejection
						// cannot tell us whether the original operation committed.
						if (attempt === 0 && isBatchSizeRejection(error)) {
							return updates.length === 1
								? rejectChunk('item_too_large')
								: state.complete(captured, 'too-large' as const)
						}
					}
				}
				if (!response) return rejectChunk('request_unknown')

				const issues: DecodeIssue[] = []
				const results = response.map(
					(result, index): TrackBatchUpdateResult => {
						const id = updates[index]!.id
						const operation = result.identity
						if (result.status !== 'updated') {
							return createFailedTrackBatchResult(
								id,
								result.status,
								result.issueCode!,
								operation
							)
						}
						try {
							const raw =
								result.track as Database['public']['Tables']['tracks']['Row']
							if (raw.id !== id || raw.user_id !== captured.userId) {
								throw new Error('Track batch response identity mismatch')
							}
							const decoded = decodeLibraryTrackRow(raw)
							issues.push(...decoded.issues)
							return {
								id,
								status: 'updated',
								success: true,
								track: decoded.row,
								issue: null,
								error: null,
								operation
							}
						} catch {
							return createFailedTrackBatchResult(
								id,
								'invalid',
								'invalid_response',
								operation
							)
						}
					}
				)
				return state.complete(captured, results, {
					issues,
					mutated: results.some((result) => result.success)
				})
			} catch (error) {
				return state.isCurrent(captured)
					? state.transportFailure(error)
					: { status: 'stale' }
			}
		},

		async delete(context, { id }) {
			const captured = await state.capture(context)
			if (!state.isLease(captured)) return captured
			try {
				const { data, error } = await dependencies.supabase
					.from('tracks')
					.delete()
					.eq('id', id)
					.eq('user_id', captured.userId)
					.select('id, user_id')
					.single()
				if (!(await state.isCurrent(captured))) return { status: 'stale' }
				if (error) return state.transportFailure(error)
				if (!data || data.id !== id || data.user_id !== captured.userId) {
					return { status: 'conflict', reason: 'integrity' }
				}
				return state.complete(captured, { id }, { mutated: true })
			} catch (error) {
				return (await state.isCurrent(captured))
					? state.transportFailure(error)
					: { status: 'stale' }
			}
		}
	}
}
