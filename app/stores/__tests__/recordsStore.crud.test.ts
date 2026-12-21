import {
	createMockLibraryRecord as createDomainRecord,
	createMockRecord
} from 'test/mocks/fixtures/records'
import { createMockTrack } from 'test/mocks/fixtures/tracks'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { decodeLibraryRecordRow } from '~/repositories/library/codecs/supabaseLibraryCodecs'
import { useTracksStore } from '../tracksStore'
import {
	cleanupResponse,
	createDeferred,
	createRecordsStore,
	expectCleanupInvocationsWithoutBodies,
	mockBoundFunctionsInvoke,
	mockQueryBuilder,
	mockStorageBucket,
	mockSupabaseClient,
	mockToast,
	mockUserStore,
	resetRecordsStoreHarness,
	successfulRemovalResponse
} from './recordsStoreTestHarness'

describe('recordsStore CRUD', () => {
	beforeEach(resetRecordsStoreHarness)
	afterEach(() => vi.useRealTimers())

	describe('createRecordWithTracks', () => {
		it('returns null when user is not signed in', async () => {
			mockUserStore.supaUser = null
			const store = createRecordsStore()

			const result = await store.createRecordWithTracks({
				title: 'Manual Record',
				tracks: []
			})

			expect(result).toBeNull()
			expect(mockSupabaseClient.rpc).not.toHaveBeenCalled()
		})

		it('reads back only the created record and its tracks, preserving the existing library', async () => {
			const store = createRecordsStore()
			const tracks = useTracksStore()
			const existing = createDomainRecord({ id: 'existing-record' })
			const existingTrack = createMockTrack({
				id: 'existing-track',
				record_id: existing.id
			})
			store.records = [existing]
			tracks.tracks = [existingTrack]
			const createdRecord = createMockRecord({
				id: 'manual-record-id',
				title: 'Manual Record'
			})
			const createdTracks = ['track-b', 'track-a'].map((id) =>
				createMockTrack({
					id,
					record_id: createdRecord.id,
					created_at: '2020-01-01T00:00:00Z'
				})
			)

			mockSupabaseClient.rpc.mockResolvedValue({
				data: {
					success: true,
					record_id: 'manual-record-id',
					tracks_inserted: 2
				},
				error: null
			})
			mockQueryBuilder.single.mockResolvedValue({
				data: createdRecord,
				error: null
			})
			mockQueryBuilder.limit.mockResolvedValue({
				data: createdTracks.map((track) => ({
					...track,
					user_id: createdRecord.user_id
				})),
				error: null
			})

			const result = await store.createRecordWithTracks({
				title: 'Manual Record',
				artistName: 'Manual Artist',
				labelName: 'Manual Label',
				catno: 'MAN-001',
				year: 2026,
				cover: 'https://example.com/cover.jpg',
				defaultGenres: ['House'],
				defaultRpm: 45,
				tracks: [
					{
						title: 'First Track',
						position: 'A1',
						duration: 180000,
						bpm: 128,
						key: 0,
						mode: 1
					},
					{
						title: 'Second Track',
						artistName: 'Other Artist',
						position: 'B1'
					}
				]
			})

			expect(mockSupabaseClient.rpc).toHaveBeenCalledWith(
				'import_record_with_tracks',
				{
					record: expect.objectContaining({
						user_id: 'test-user-id',
						title: 'Manual Record',
						artists: [{ name: 'Manual Artist', role: null }],
						labels: [{ name: 'Manual Label', catno: 'MAN-001' }],
						year: 2026,
						cover: 'https://example.com/cover.jpg'
					}),
					tracks: [
						expect.objectContaining({
							title: 'First Track',
							position: 'A1',
							artists: [{ name: 'Manual Artist', role: null }],
							genres: ['House'],
							rpm: 45
						}),
						expect.objectContaining({
							title: 'Second Track',
							position: 'B1',
							artists: [{ name: 'Other Artist', role: null }],
							genres: ['House'],
							rpm: 45
						})
					]
				}
			)
			expect(mockSupabaseClient.from.mock.calls).toEqual([
				['records'],
				['tracks']
			])
			expect(mockQueryBuilder.eq.mock.calls).toEqual([
				['user_id', createdRecord.user_id],
				['id', createdRecord.id],
				['user_id', createdRecord.user_id],
				['record_id', createdRecord.id]
			])
			expect(result).toEqual(decodeLibraryRecordRow(createdRecord).row)
			expect(store.getRecordById(existing.id)).toBe(existing)
			expect(store.getRecordById(createdRecord.id)).toBe(result)
			expect(tracks.tracks).toEqual([existingTrack, ...createdTracks])
			expect(mockToast.warning).not.toHaveBeenCalled()
		})

		it('keeps a manual creation when older record and track lists finish later', async () => {
			const oldResponse = createDeferred<{
				data: DatabaseRecord[]
				error: null
			}>()
			const createdRecord = createMockRecord({
				id: 'manual-record-id',
				title: 'Authoritative manual record'
			})
			const createdTrack = createMockTrack({
				id: 'created-track',
				record_id: createdRecord.id
			})
			mockQueryBuilder.single.mockResolvedValueOnce({
				data: createdRecord,
				error: null
			})
			mockQueryBuilder.limit
				.mockReturnValueOnce(oldResponse.promise)
				.mockReturnValueOnce(oldResponse.promise)
				.mockResolvedValueOnce({
					data: [{ ...createdTrack, user_id: createdRecord.user_id }],
					error: null
				})
			mockSupabaseClient.rpc.mockResolvedValue({
				data: {
					success: true,
					record_id: 'manual-record-id',
					tracks_inserted: 1
				},
				error: null
			})
			const store = createRecordsStore()
			const tracks = useTracksStore()
			const oldFetch = store.fetchAllRecords()
			const oldTracksFetch = tracks.fetchAllTracks()
			await vi.waitFor(() =>
				expect(mockQueryBuilder.limit).toHaveBeenCalledTimes(2)
			)

			const creation = await store.createRecordWithTracks({
				title: 'Manual record',
				tracks: [{ title: 'Track' }]
			})
			const expectedRecord = decodeLibraryRecordRow(createdRecord).row
			expect(creation).toEqual(expectedRecord)
			expect(tracks.tracks).toEqual([createdTrack])

			oldResponse.resolve({ data: [], error: null })
			await expect(oldFetch).resolves.toBe(true)
			await expect(oldTracksFetch).resolves.toBe(true)
			expect(store.records).toEqual([expectedRecord])
			expect(tracks.tracks).toEqual([createdTrack])
		})

		it.each(['record', 'track'] as const)(
			'does not restore a deleted %s after a refresh confirms the deletion during manual readback',
			async (deleted) => {
				const store = createRecordsStore()
				const tracks = useTracksStore()
				const record = createMockRecord()
				const track = {
					...createMockTrack({ record_id: record.id }),
					user_id: record.user_id
				}
				const readback = createDeferred<{
					data: (typeof track)[]
					error: null
				}>()
				mockSupabaseClient.rpc.mockResolvedValueOnce({
					data: { success: true, record_id: record.id, tracks_inserted: 1 },
					error: null
				})
				mockQueryBuilder.single.mockResolvedValueOnce({
					data: record,
					error: null
				})
				mockQueryBuilder.limit.mockReturnValueOnce(readback.promise)
				const creation = store.createRecordWithTracks({
					title: record.title,
					tracks: [{ title: track.title }]
				})
				await vi.waitFor(() =>
					expect(mockQueryBuilder.limit).toHaveBeenCalledOnce()
				)

				// Another refresh can expose the committed rows before the targeted read finishes.
				mockQueryBuilder.limit
					.mockResolvedValueOnce({ data: [record], error: null })
					.mockResolvedValueOnce({ data: [track], error: null })
				await expect(store.fetchAllRecords()).resolves.toBe(true)
				await expect(tracks.fetchAllTracks()).resolves.toBe(true)
				if (deleted === 'record') {
					await expect(
						store.removeRecordFromCollection(record.id)
					).resolves.toBe(true)
					tracks.removeTracksByRecordId(record.id)
					await expect(store.fetchAllRecords()).resolves.toBe(true)
				} else {
					mockQueryBuilder.single.mockResolvedValueOnce({
						data: { id: track.id, user_id: record.user_id },
						error: null
					})
					await expect(tracks.deleteTrack(track.id)).resolves.toBe(true)
				}
				await expect(tracks.fetchAllTracks()).resolves.toBe(true)
				readback.resolve({ data: [track], error: null })

				const expected =
					deleted === 'record' ? null : decodeLibraryRecordRow(record).row
				await expect(creation).resolves.toEqual(expected)
				expect(store.records).toEqual(expected ? [expected] : [])
				expect(tracks.tracks).toEqual([])
			}
		)

		it('returns committed manual creation when presentation refresh fails', async () => {
			const consoleError = vi
				.spyOn(console, 'error')
				.mockImplementation(() => undefined)
			mockSupabaseClient.rpc.mockResolvedValue({
				data: {
					success: true,
					record_id: 'manual-record-id',
					tracks_inserted: 0
				},
				error: null
			})
			mockQueryBuilder.single.mockResolvedValue({
				data: null,
				error: new Error('Refresh failed')
			})
			const store = createRecordsStore()

			try {
				const result = await store.createRecordWithTracks({
					title: 'Manual record',
					tracks: []
				})

				expect(result).toMatchObject({
					id: 'manual-record-id',
					title: 'Manual record'
				})
				expect(store.getRecordById('manual-record-id')).toEqual(result)
				expect(mockSupabaseClient.from.mock.calls).toEqual([['records']])
				expect(mockToast.success).toHaveBeenCalledWith(
					'Record created successfully.'
				)
				expect(mockToast.warning).toHaveBeenCalledWith(
					'Record created, but your library could not be fully refreshed.'
				)
				expect(mockToast.error).not.toHaveBeenCalledWith(
					'Error creating record.'
				)
			} finally {
				consoleError.mockRestore()
			}
		})

		it('keeps the canonical record but rejects tracks from another record', async () => {
			const record = createMockRecord()
			mockSupabaseClient.rpc.mockResolvedValue({
				data: { success: true, record_id: record.id, tracks_inserted: 1 },
				error: null
			})
			mockQueryBuilder.single.mockResolvedValue({ data: record, error: null })
			mockQueryBuilder.limit.mockResolvedValue({
				data: [
					{
						...createMockTrack({ record_id: 'other-record' }),
						user_id: record.user_id
					}
				],
				error: null
			})
			const result = await createRecordsStore().createRecordWithTracks({
				title: 'Manual record',
				tracks: [{ title: 'Track' }]
			})

			expect(result).toEqual(decodeLibraryRecordRow(record).row)
			expect(useTracksStore().tracks).toEqual([])
			expect(mockToast.warning).toHaveBeenCalledOnce()
		})

		it('drops both reads when the account changes after the write', async () => {
			const record = createMockRecord()
			const read = createDeferred<{ data: DatabaseRecord; error: null }>()
			mockSupabaseClient.rpc.mockResolvedValue({
				data: { success: true, record_id: record.id, tracks_inserted: 1 },
				error: null
			})
			mockQueryBuilder.single.mockReturnValueOnce(read.promise)
			mockQueryBuilder.limit.mockResolvedValue({
				data: [
					{
						...createMockTrack({ record_id: record.id }),
						user_id: record.user_id
					}
				],
				error: null
			})
			const store = createRecordsStore()
			const pending = store.createRecordWithTracks({
				title: 'Manual record',
				tracks: [{ title: 'Track' }]
			})
			await vi.waitFor(() =>
				expect(mockQueryBuilder.limit).toHaveBeenCalledOnce()
			)
			store.clearRecords()
			useTracksStore().clearTracks()
			mockUserStore.supaUser = { id: 'other-user' }
			read.resolve({ data: record, error: null })

			await expect(pending).resolves.toBeNull()
			expect(store.records).toEqual([])
			expect(useTracksStore().tracks).toEqual([])
			expect(mockToast.success).not.toHaveBeenCalled()
		})

		it('returns null on RPC error', async () => {
			const store = createRecordsStore()
			mockSupabaseClient.rpc.mockResolvedValue({
				data: null,
				error: new Error('Import failed')
			})

			const result = await store.createRecordWithTracks({
				title: 'Manual Record',
				tracks: []
			})

			expect(result).toBeNull()
		})

		it('does not start replacement-account fetches after stale manual creation', async () => {
			const accountAImport = createDeferred<{
				data: {
					record_id: string
					success: true
					tracks_inserted: number
				}
				error: null
			}>()
			mockSupabaseClient.rpc.mockReturnValueOnce(accountAImport.promise)
			const store = createRecordsStore()
			const creation = store.createRecordWithTracks({
				title: 'Account A record',
				tracks: [{ title: 'Account A track' }]
			})
			await vi.waitFor(() =>
				expect(mockSupabaseClient.rpc).toHaveBeenCalledWith(
					'import_record_with_tracks',
					expect.anything()
				)
			)

			store.clearRecords()
			mockUserStore.supaUser = { id: 'replacement-user-id' }
			store.records = [
				createDomainRecord({ id: 'record-b', title: 'Replacement record' })
			]
			accountAImport.resolve({
				data: {
					record_id: 'record-a',
					success: true,
					tracks_inserted: 1
				},
				error: null
			})

			await expect(creation).resolves.toBeNull()
			expect(mockSupabaseClient.from).not.toHaveBeenCalled()
			expect(useTracksStore().tracks).toEqual([])
			expect(store.records.map((record) => record.id)).toEqual(['record-b'])
			expect(mockToast.success).not.toHaveBeenCalled()
		})
	})

	describe('updateRecord', () => {
		it('returns null when record not found', async () => {
			const store = createRecordsStore()
			store.records = [createDomainRecord({ id: 'existing-record' })]

			const result = await store.updateRecord('non-existent', {
				title: 'Updated'
			})

			expect(result).toBeNull()
		})

		it('performs optimistic update', async () => {
			const store = createRecordsStore()
			store.records = [
				createDomainRecord({ id: 'record-1', title: 'Original' })
			]

			const updatePromise = store.updateRecord('record-1', { title: 'Updated' })

			// Record should be optimistically updated
			expect(store.records[0]!.title).toBe('Updated')

			mockQueryBuilder.single.mockResolvedValue({
				data: createMockRecord({ id: 'record-1', title: 'Updated' }),
				error: null
			})

			await updatePromise
		})

		it('reverts on update error', async () => {
			const store = createRecordsStore()
			store.records = [
				createDomainRecord({ id: 'record-1', title: 'Original' })
			]
			mockQueryBuilder.single.mockResolvedValue({
				data: null,
				error: new Error('Update failed')
			})

			await store.updateRecord('record-1', { title: 'Updated' })

			expect(store.records[0]!.title).toBe('Original')
		})

		it('updates with server response on success', async () => {
			const store = createRecordsStore()
			store.records = [
				createDomainRecord({ id: 'record-1', title: 'Original' })
			]
			const serverResponse = createMockRecord({
				id: 'record-1',
				title: 'Updated',
				updated_at: '2024-01-01T00:00:00Z'
			})
			mockQueryBuilder.single.mockResolvedValue({
				data: serverResponse,
				error: null
			})

			await store.updateRecord('record-1', { title: 'Updated' })

			expect(store.records[0]!.updated_at).toBe('2024-01-01T00:00:00Z')
		})

		it('decodes the updated record response before assignment', async () => {
			const consoleWarn = vi
				.spyOn(console, 'warn')
				.mockImplementation(() => undefined)
			const store = createRecordsStore()
			store.records = [createDomainRecord({ id: 'record-1' })]
			mockQueryBuilder.single.mockResolvedValue({
				data: { ...createMockRecord({ id: 'record-1' }), labels: 'invalid' },
				error: null
			})

			try {
				const result = await store.updateRecord('record-1', {
					title: 'Updated'
				})

				expect(result?.labels).toEqual([])
				expect(store.records[0]!.labels).toEqual([])
				expect(consoleWarn).toHaveBeenCalledOnce()
				expect(mockToast.warning).toHaveBeenCalledOnce()
			} finally {
				consoleWarn.mockRestore()
			}
		})

		it('sets isUpdatingRecord during update', async () => {
			const store = createRecordsStore()
			store.records = [createDomainRecord({ id: 'record-1' })]
			mockQueryBuilder.single.mockResolvedValue({
				data: createMockRecord({ id: 'record-1' }),
				error: null
			})

			const updatePromise = store.updateRecord('record-1', { title: 'Updated' })
			expect(store.isUpdatingRecord).toBe(true)

			await updatePromise
			expect(store.isUpdatingRecord).toBe(false)
		})

		it.each([
			{
				label: 'success',
				response: createMockRecord({
					id: 'record-target',
					title: 'Server target'
				}),
				expectedTitle: 'Server target'
			},
			{
				label: 'failure',
				response: null,
				expectedTitle: 'Original target'
			}
		])(
			're-finds a reordered record before $label commit or rollback',
			async ({ response, expectedTitle }) => {
				const serverResponse = createDeferred<{
					data: DatabaseRecord | null
					error: Error | null
				}>()
				mockQueryBuilder.single.mockReturnValueOnce(serverResponse.promise)
				const consoleError = vi
					.spyOn(console, 'error')
					.mockImplementation(() => undefined)
				const store = createRecordsStore()
				const target = createDomainRecord({
					id: 'record-target',
					title: 'Original target'
				})
				const unrelated = createDomainRecord({
					id: 'record-unrelated',
					title: 'Unrelated'
				})
				store.records = [target, unrelated]

				try {
					const update = store.updateRecord('record-target', {
						title: 'Optimistic target'
					})
					const optimisticTarget = store.getRecordById('record-target')!
					store.records = [unrelated, optimisticTarget]
					await vi.waitFor(() =>
						expect(mockQueryBuilder.single).toHaveBeenCalledOnce()
					)

					serverResponse.resolve({
						data: response,
						error: response ? null : new Error('Update failed')
					})
					await update

					expect(store.records.map(({ id }) => id)).toEqual([
						'record-unrelated',
						'record-target'
					])
					expect(store.getRecordById('record-target')?.title).toBe(
						expectedTitle
					)
					expect(store.getRecordById('record-unrelated')?.title).toBe(
						'Unrelated'
					)
				} finally {
					consoleError.mockRestore()
				}
			}
		)

		it('preserves a committed update over an older fetch response', async () => {
			const oldFetchResponse = createDeferred<{
				data: DatabaseRecord[]
				error: null
			}>()
			const originalRow = createMockRecord({
				id: 'record-1',
				title: 'Original'
			})
			const original = decodeLibraryRecordRow(originalRow).row
			const updated = createMockRecord({
				id: 'record-1',
				title: 'Updated on server'
			})
			mockQueryBuilder.limit.mockReturnValueOnce(oldFetchResponse.promise)
			mockQueryBuilder.single.mockResolvedValueOnce({
				data: updated,
				error: null
			})
			const store = createRecordsStore()
			store.records = [original]
			const oldFetch = store.fetchAllRecords()
			await vi.waitFor(() =>
				expect(mockQueryBuilder.limit).toHaveBeenCalledOnce()
			)

			const expectedUpdate = decodeLibraryRecordRow(updated).row
			await expect(
				store.updateRecord('record-1', { title: 'Updated on server' })
			).resolves.toEqual(expectedUpdate)
			oldFetchResponse.resolve({ data: [originalRow], error: null })
			await expect(oldFetch).resolves.toBe(true)

			expect(store.getRecordById('record-1')).toEqual(expectedUpdate)
		})

		it('serializes same-record updates in submission order', async () => {
			const firstResponse = createDeferred<{
				data: DatabaseRecord
				error: null
			}>()
			mockQueryBuilder.single
				.mockReturnValueOnce(firstResponse.promise)
				.mockResolvedValueOnce({
					data: createMockRecord({
						id: 'record-1',
						title: 'Second server update'
					}),
					error: null
				})
			const store = createRecordsStore()
			store.records = [
				createDomainRecord({ id: 'record-1', title: 'Original' })
			]

			const first = store.updateRecord('record-1', { title: 'First update' })
			const second = store.updateRecord('record-1', { title: 'Second update' })
			await vi.waitFor(() =>
				expect(mockQueryBuilder.single).toHaveBeenCalledOnce()
			)
			firstResponse.resolve({
				data: createMockRecord({
					id: 'record-1',
					title: 'First server update'
				}),
				error: null
			})
			await vi.waitFor(() =>
				expect(mockQueryBuilder.single).toHaveBeenCalledTimes(2)
			)
			await Promise.all([first, second])

			expect(store.getRecordById('record-1')?.title).toBe(
				'Second server update'
			)
		})

		it('runs a same-record collection removal only after its update settles', async () => {
			const updateResponse = createDeferred<{
				data: DatabaseRecord
				error: null
			}>()
			mockQueryBuilder.single.mockReturnValueOnce(updateResponse.promise)
			const store = createRecordsStore()
			store.records = [
				createDomainRecord({ id: 'record-1', title: 'Original' })
			]

			const update = store.updateRecord('record-1', { title: 'Updated' })
			const deletion = store.removeRecordFromCollection('record-1')
			await vi.waitFor(() =>
				expect(mockQueryBuilder.single).toHaveBeenCalledOnce()
			)
			expect(mockSupabaseClient.rpc).not.toHaveBeenCalled()

			updateResponse.resolve({
				data: createMockRecord({ id: 'record-1', title: 'Updated' }),
				error: null
			})
			await vi.waitFor(() =>
				expect(mockSupabaseClient.rpc).toHaveBeenCalledWith(
					'remove_record_from_collection',
					{ target_record_id: 'record-1' }
				)
			)
			await expect(Promise.all([update, deletion])).resolves.toEqual([
				expect.objectContaining({ title: 'Updated' }),
				true
			])
			expect(store.getRecordById('record-1')).toBeUndefined()
		})

		it.each([
			{
				label: 'success',
				response: {
					data: createMockRecord({ id: 'record-1', title: 'A response' }),
					error: null
				}
			},
			{
				label: 'failure',
				response: { data: null, error: new Error('A update failed') }
			}
		])(
			'does not let stale A update $label replace or roll back B',
			async ({ response }) => {
				const accountAUpdate = createDeferred<typeof response>()
				mockQueryBuilder.single.mockReturnValueOnce(accountAUpdate.promise)
				const store = createRecordsStore()
				store.records = [
					createDomainRecord({ id: 'record-1', title: 'Account A' })
				]
				const update = store.updateRecord('record-1', { title: 'A optimistic' })
				expect(store.records[0]!.title).toBe('A optimistic')
				await vi.waitFor(() =>
					expect(mockQueryBuilder.single).toHaveBeenCalledOnce()
				)

				store.clearRecords()
				mockUserStore.supaUser = { id: 'replacement-user-id' }
				store.records = [
					createDomainRecord({
						id: 'record-1',
						title: 'Account B'
					})
				]
				mockToast.success.mockClear()
				mockToast.error.mockClear()
				accountAUpdate.resolve(response)

				await expect(update).resolves.toBeNull()
				expect(store.records[0]!.title).toBe('Account B')
				expect(mockToast.success).not.toHaveBeenCalled()
				expect(mockToast.error).not.toHaveBeenCalled()
			}
		)
	})

	describe('record removal lifecycle', () => {
		it('waits for cleanup begun after the committed removal epoch', async () => {
			const store = createRecordsStore()
			store.records = [createDomainRecord({ id: 'record-1' })]
			const oldEmptyPage = createDeferred<ReturnType<typeof cleanupResponse>>()
			const postDeletePage =
				createDeferred<ReturnType<typeof cleanupResponse>>()
			mockBoundFunctionsInvoke
				.mockReturnValueOnce(oldEmptyPage.promise)
				.mockReturnValueOnce(postDeletePage.promise)

			const backgroundDrain = store.drainCoverCleanup()
			await vi.waitFor(() => expectCleanupInvocationsWithoutBodies(1))
			const deletion = store.removeRecordFromCollection('record-1')
			let didDeletionSettle = false
			void deletion.then(() => {
				didDeletionSettle = true
			})
			await vi.waitFor(() =>
				expect(mockSupabaseClient.rpc).toHaveBeenCalledWith(
					'remove_record_from_collection',
					{ target_record_id: 'record-1' }
				)
			)

			oldEmptyPage.resolve(cleanupResponse())
			await vi.waitFor(() => expectCleanupInvocationsWithoutBodies(2))
			expect(didDeletionSettle).toBe(false)

			postDeletePage.resolve(cleanupResponse())
			await expect(deletion).resolves.toBe(true)
			await expect(backgroundDrain).resolves.toBe(true)
		})

		it('drains managed cover cleanup after the record is removed', async () => {
			const store = createRecordsStore()
			store.records = [
				createDomainRecord({
					id: 'record-1',
					cover: {
						kind: 'cloud',
						assetId: 'test-user-id/record-1/custom.webp',
						fallbackUrl: null
					}
				})
			]
			const result = await store.removeRecordFromCollection('record-1')

			expect(result).toBe(true)
			expectCleanupInvocationsWithoutBodies(1)
			expect(mockStorageBucket.remove).not.toHaveBeenCalled()
		})

		it('keeps a successful removal successful when queue draining fails', async () => {
			const consoleError = vi
				.spyOn(console, 'error')
				.mockImplementation(() => undefined)
			try {
				const store = createRecordsStore()
				store.records = [createDomainRecord({ id: 'record-1' })]
				mockBoundFunctionsInvoke.mockResolvedValue({
					data: null,
					error: new Error('private cleanup failure')
				})

				await expect(
					store.removeRecordFromCollection('record-1')
				).resolves.toBe(true)

				expect(store.records).toEqual([])
				expect(mockToast.success).toHaveBeenCalledWith(
					'Record removed from collection'
				)
				expect(mockToast.warning).toHaveBeenCalledWith(
					'Some old cover files still need cleanup.'
				)
				expect(consoleError).toHaveBeenCalledWith(
					'Failed to drain record cover cleanup.'
				)
			} finally {
				consoleError.mockRestore()
			}
		})

		it('returns false when the server cannot find the record', async () => {
			const store = createRecordsStore()
			store.records = [createDomainRecord({ id: 'existing-record' })]
			mockSupabaseClient.rpc.mockResolvedValueOnce({
				data: null,
				error: new Error('Record not found')
			})

			const result = await store.removeRecordFromCollection('non-existent')

			expect(result).toBe(false)
		})

		it('waits for the committed RPC before removing local state', async () => {
			const store = createRecordsStore()
			store.records = [
				createDomainRecord({ id: 'record-1' }),
				createDomainRecord({ id: 'record-2' })
			]
			const removalResponse =
				createDeferred<ReturnType<typeof successfulRemovalResponse>>()
			mockSupabaseClient.rpc.mockReturnValueOnce(removalResponse.promise)

			const removal = store.removeRecordFromCollection('record-1')
			await vi.waitFor(() =>
				expect(mockSupabaseClient.rpc).toHaveBeenCalledOnce()
			)

			expect(store.records.map((record) => record.id)).toEqual([
				'record-1',
				'record-2'
			])

			removalResponse.resolve(successfulRemovalResponse('record-1'))
			await expect(removal).resolves.toBe(true)
			expect(store.records.map((record) => record.id)).toEqual(['record-2'])
		})

		it('keeps local state unchanged on removal error', async () => {
			const store = createRecordsStore()
			const record1 = createDomainRecord({ id: 'record-1' })
			const record2 = createDomainRecord({ id: 'record-2' })
			store.records = [record1, record2]
			mockSupabaseClient.rpc.mockResolvedValueOnce({
				data: null,
				error: new Error('Removal failed')
			})

			await expect(store.removeRecordFromCollection('record-1')).resolves.toBe(
				false
			)

			expect(store.records.length).toBe(2)
			expect(store.records[0]!.id).toBe('record-1')
		})

		it('returns true on successful removal', async () => {
			const store = createRecordsStore()
			store.records = [createDomainRecord({ id: 'record-1' })]
			const result = await store.removeRecordFromCollection('record-1')

			expect(result).toBe(true)
			expect(store.records.length).toBe(0)
		})

		it('does not resurrect a committed removal from an older fetch', async () => {
			const oldFetchResponse = createDeferred<{
				data: DatabaseRecord[]
				error: null
			}>()
			const deletedRecordRow = createMockRecord({ id: 'record-1' })
			const deletedRecord = decodeLibraryRecordRow(deletedRecordRow).row
			mockQueryBuilder.limit.mockReturnValueOnce(oldFetchResponse.promise)
			const store = createRecordsStore()
			store.records = [deletedRecord]
			const oldFetch = store.fetchAllRecords()
			await vi.waitFor(() =>
				expect(mockQueryBuilder.limit).toHaveBeenCalledOnce()
			)

			await expect(store.removeRecordFromCollection('record-1')).resolves.toBe(
				true
			)
			oldFetchResponse.resolve({ data: [deletedRecordRow], error: null })
			await expect(oldFetch).resolves.toBe(true)

			expect(store.getRecordById('record-1')).toBeUndefined()
		})

		it('sets isDeletingRecord during removal', async () => {
			const store = createRecordsStore()
			store.records = [createDomainRecord({ id: 'record-1' })]

			const removalPromise = store.removeRecordFromCollection('record-1')
			expect(store.isDeletingRecord).toBe(true)

			await removalPromise
			expect(store.isDeletingRecord).toBe(false)
		})
	})

	describe('removeRecordFromCollection', () => {
		it('calls the transactional cleanup RPC', async () => {
			const store = createRecordsStore()
			store.records = [createDomainRecord({ id: 'record-1' })]

			await store.removeRecordFromCollection('record-1')

			expect(mockSupabaseClient.rpc).toHaveBeenCalledWith(
				'remove_record_from_collection',
				{ target_record_id: 'record-1' }
			)
		})

		it('removes only record-owned local state on success', async () => {
			const store = createRecordsStore()
			const record = createDomainRecord({
				id: 'record-1',
				title: 'Record One'
			})
			store.records = [record, createDomainRecord({ id: 'record-2' })]
			await store.performSearch('Record One')

			const result = await store.removeRecordFromCollection('record-1')

			expect(result).toBe(true)
			expect(store.records.map((item) => item.id)).toEqual(['record-2'])
			expect(store.searchResults).toEqual([])
			expectCleanupInvocationsWithoutBodies(1)
		})

		it('keeps local state unchanged when the RPC fails', async () => {
			const store = createRecordsStore()
			const record = createDomainRecord({ id: 'record-1' })
			store.records = [record]
			await store.performSearch(record.title)
			mockSupabaseClient.rpc.mockResolvedValue({
				data: null,
				error: new Error('Cleanup failed')
			})

			const result = await store.removeRecordFromCollection('record-1')

			expect(result).toBe(false)
			expect(store.records).toEqual([record])
			expect(store.searchResults).toEqual([record])
		})

		it.each([
			{ label: 'null', data: null },
			{
				label: 'unsuccessful',
				data: { success: false, record_id: 'record-1' }
			},
			{
				label: 'wrong record',
				data: { success: true, record_id: 'record-2' }
			}
		])(
			'keeps local state unchanged for a $label success payload',
			async ({ data }) => {
				const store = createRecordsStore()
				const record = createDomainRecord({ id: 'record-1' })
				store.records = [record]
				mockSupabaseClient.rpc.mockResolvedValueOnce({ data, error: null })

				await expect(
					store.removeRecordFromCollection('record-1')
				).resolves.toBe(false)

				expect(store.records).toEqual([record])
				expect(mockBoundFunctionsInvoke).not.toHaveBeenCalled()
			}
		)

		it.each([
			{ label: 'success', response: successfulRemovalResponse('record-1') },
			{
				label: 'failure',
				response: { data: null, error: new Error('A removal failed') }
			}
		])(
			'does not let stale A collection-removal $label mutate or clean B',
			async ({ response }) => {
				const accountARemoval = createDeferred<typeof response>()
				mockSupabaseClient.rpc.mockReturnValueOnce(accountARemoval.promise)
				const store = createRecordsStore()
				store.records = [createDomainRecord({ id: 'record-1' })]
				const removal = store.removeRecordFromCollection('record-1')
				await vi.waitFor(() =>
					expect(mockSupabaseClient.rpc).toHaveBeenCalledWith(
						'remove_record_from_collection',
						{ target_record_id: 'record-1' }
					)
				)

				store.clearRecords()
				mockUserStore.supaUser = { id: 'replacement-user-id' }
				store.records = [
					createDomainRecord({
						id: 'record-1',
						title: 'Account B'
					})
				]
				mockToast.success.mockClear()
				mockToast.error.mockClear()
				accountARemoval.resolve(response)

				await expect(removal).resolves.toBe(false)
				expect(store.records).toHaveLength(1)
				expect(store.records[0]!.title).toBe('Account B')
				expect(mockBoundFunctionsInvoke).not.toHaveBeenCalled()
				expect(mockToast.success).not.toHaveBeenCalled()
				expect(mockToast.error).not.toHaveBeenCalled()
			}
		)
	})
	it('refreshes a rejected metadata edit and preserves the full original version precondition', async () => {
		const row = createMockRecord({
			id: 'record-cas',
			title: 'Original',
			updated_at: '2026-10-24T00:00:00.000001Z'
		})
		const latest = {
			...row,
			title: 'Remote title',
			year: 2001,
			updated_at: '2026-10-24T00:00:00.000002Z'
		}
		const store = createRecordsStore()
		store.records = [decodeLibraryRecordRow(row).row]
		mockQueryBuilder.maybeSingle.mockResolvedValue({ data: null, error: null })
		mockQueryBuilder.limit.mockResolvedValue({ data: [latest], error: null })
		const onConflict = vi.fn()
		await expect(
			store.updateRecord(
				row.id,
				{ title: 'My title' },
				{ expectedUpdatedAt: row.updated_at, onConflict }
			)
		).resolves.toBeNull()
		expect(mockQueryBuilder.eq).toHaveBeenCalledWith(
			'updated_at',
			row.updated_at
		)
		expect(onConflict).toHaveBeenCalledWith(
			expect.objectContaining({
				title: 'Remote title',
				year: 2001,
				updated_at: latest.updated_at
			})
		)
		expect(store.records[0]!.title).toBe('Remote title')
		expect(mockToast.success).not.toHaveBeenCalled()
	})
	it('suppresses a conflict refresh that finishes after the account store is cleared', async () => {
		const original = createMockRecord({ id: 'record-late-conflict' })
		const store = createRecordsStore()
		store.records = [decodeLibraryRecordRow(original).row]
		const delayed = createDeferred<{ data: (typeof original)[]; error: null }>()
		mockQueryBuilder.maybeSingle.mockResolvedValue({ data: null, error: null })
		mockQueryBuilder.limit.mockReturnValueOnce(delayed.promise)
		const onConflict = vi.fn()
		const pending = store.updateRecord(
			original.id,
			{ title: 'Local' },
			{ expectedUpdatedAt: original.updated_at, onConflict }
		)
		await vi.waitFor(() =>
			expect(mockQueryBuilder.limit).toHaveBeenCalledOnce()
		)
		store.clearRecords()
		const replacement = createDomainRecord({
			id: original.id,
			title: 'Replacement workspace'
		})
		store.records = [replacement]
		delayed.resolve({
			data: [{ ...original, title: 'Old account response' }],
			error: null
		})
		await expect(pending).resolves.toBeNull()
		expect(onConflict).not.toHaveBeenCalled()
		expect(store.records).toEqual([replacement])
	})
})
