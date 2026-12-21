import { createTrackEnrichmentDraftFixture } from 'test/fixtures/trackEnrichmentDraft'
import { describe, expect, it } from 'vitest'
import type { LibraryRecord, LibraryTrack } from '~~/shared/types/library'
import {
	decodeBrowserDeviceDraftRepository,
	decodeBrowserDraftLease,
	decodeBrowserDraftLeaseRow,
	decodeBrowserRepositoryChange,
	decodeBrowserWorkflowDraft,
	decodeBrowserWorkflowDraftReadState,
	decodeBrowserWorkflowDraftRow,
	decodeLibraryRecord,
	decodeLibraryTrack,
	encodeBrowserDraftLeaseRow,
	encodeBrowserDraftLeaseTombstone,
	encodeBrowserWorkflowDraftRow
} from './browserLibraryCodecs'
import { BrowserStorageCodecError } from './browserLibraryErrors'
import {
	BROWSER_LIBRARY_BROADCAST_PROTOCOL_VERSION,
	type BrowserRepositoryChange,
	type BrowserWorkflowDraft
} from './browserLibraryTypes'

const NOW = '2026-07-23T00:00:00.000Z'

const record: LibraryRecord = {
	id: 'record-a',
	title: 'Release A',
	artists: [{ discogs_id: 1, name: 'Artist A', role: null }],
	labels: [{ name: 'Label A', thumbnail_url: '' }],
	year: 2026,
	cover: {
		kind: 'browser',
		assetId: 'record-a/cover-a',
		fallbackUrl: null
	},
	discogs_id: 10,
	discogs_release_url: 'https://www.discogs.com/release/10',
	created_at: NOW,
	updated_at: NOW
}

const track: LibraryTrack = {
	id: 'track-a',
	record_id: 'record-a',
	title: 'Track A',
	artists: [{ name: 'Artist A' }],
	extraartists: [],
	position: 'A1',
	duration: 360,
	bpm: 124,
	rpm: 33,
	key: 7,
	mode: 0,
	genres: ['House'],
	time_signature_upper: 4,
	time_signature_lower: 4,
	playable: true,
	beatport_data: null,
	audio_features: null,
	created_at: NOW,
	updated_at: NOW
}

function expectCodecPath(action: () => unknown, path: string) {
	try {
		action()
	} catch (error) {
		expect(error).toBeInstanceOf(BrowserStorageCodecError)
		expect((error as BrowserStorageCodecError).path).toBe(path)
		return
	}
	throw new Error(`Expected codec failure at ${path}.`)
}

describe('record and track import codecs', () => {
	it('accepts valid records and tracks', () => {
		expect(decodeLibraryRecord(record)).toEqual(record)
		expect(decodeLibraryTrack(track)).toEqual(track)
	})

	it('rejects identity fields, raw audio and cloud-only cover references', () => {
		expectCodecPath(
			() => decodeLibraryRecord({ ...record, user_id: 'account-a' }),
			'/record/user_id'
		)
		expectCodecPath(
			() =>
				decodeLibraryTrack({ ...track, rawAudio: new Blob(['private audio']) }),
			'/track/rawAudio'
		)
		expectCodecPath(
			() =>
				decodeLibraryRecord({
					...record,
					cover: {
						kind: 'cloud',
						assetId: 'account-a/cover.webp',
						fallbackUrl: null
					}
				}),
			'/record/cover/kind'
		)
	})

	it('accepts ordinary cover queries and rejects credentials', () => {
		const url = 'https://cdn.example.test/cover.webp?page=1&sort=title'
		const input = { ...record, cover: { kind: 'external', url } }
		expect(decodeLibraryRecord(input)).toEqual(input)

		for (const unsafeUrl of [
			'https://cdn.example.test/cover.webp?X-Amz-Signature=secret',
			'https://user:password@cdn.example.test/cover.webp',
			'https://cdn.example.test/cover.webp?access_token=secret',
			'https://cdn.example.test/cover.webp?api_key=secret',
			'https://cdn.example.test/cover.webp#access_token=secret'
		]) {
			expectCodecPath(
				() =>
					decodeLibraryRecord({
						...record,
						cover: { kind: 'external', url: unsafeUrl }
					}),
				'/record/cover/url'
			)
		}
	})

	it('rejects credentials in nested record and track URLs', () => {
		const unsafeUrl = 'https://cdn.example.test/file#access_token=secret'
		expectCodecPath(
			() => decodeLibraryRecord({ ...record, discogs_release_url: unsafeUrl }),
			'/record/discogs_release_url'
		)
		expectCodecPath(
			() =>
				decodeLibraryRecord({
					...record,
					labels: [{ name: 'Label A', thumbnail_url: unsafeUrl }]
				}),
			'/record/labels/0/thumbnail_url'
		)
		const beatport = {
			accessed: Date.parse(NOW),
			url: 'https://www.beatport.com/track/example/1',
			genre: 'House',
			bpm: 124,
			key: 'A Minor',
			img: 'https://geo-media.beatport.com/image.jpg'
		}
		for (const field of ['url', 'img']) {
			expectCodecPath(
				() =>
					decodeLibraryTrack({
						...track,
						beatport_data: { ...beatport, [field]: unsafeUrl }
					}),
				`/track/beatport_data/${field}`
			)
		}
	})

	it('checks logical cover ownership, paths, URLs, and extra fields', () => {
		const cover = {
			kind: 'browser',
			assetId: 'record-a/550e8400-e29b-41d4-a716-446655440000.webp',
			fallbackUrl: null
		}
		expect(decodeLibraryRecord({ ...record, cover }).cover).toEqual(cover)

		for (const assetId of [
			'account-id/file.webp',
			'/Users/alice/Music/cover.webp',
			'\\\\server\\private\\cover.webp',
			'C:\\Users\\alice\\cover.webp',
			'file:///Users/alice/cover.webp',
			'https://private.example.test/cover.webp?signature=secret',
			'../private/cover.webp',
			'record-a/../private.webp',
			'record-a%2F..%2Fprivate.webp',
			'record-a%252F..%252Fprivate.webp',
			'record-a/%252e%252e/private.webp'
		]) {
			expectCodecPath(
				() => decodeLibraryRecord({ ...record, cover: { ...cover, assetId } }),
				'/record/cover/assetId'
			)
		}
		for (const fallbackUrl of [
			'https://cdn.example.test/fallback.webp#access_token=secret',
			'https://private.example.test/cover.webp?X-Amz-Signature=secret'
		]) {
			expectCodecPath(
				() =>
					decodeLibraryRecord({ ...record, cover: { ...cover, fallbackUrl } }),
				'/record/cover/fallbackUrl'
			)
		}
		const file = new File(['raw'], 'cover.webp', { type: 'image/webp' })
		expectCodecPath(
			() => decodeLibraryRecord({ ...record, cover: { ...cover, file } }),
			'/record/cover/file'
		)
	})
})

describe('browser draft and broadcast codecs', () => {
	it('separates strict draft envelopes from isolated payload read states', () => {
		const identity = {
			workspaceId: 'workspace-a',
			repositoryId: 'repository-a'
		}
		const payload = createTrackEnrichmentDraftFixture()
		const draft: BrowserWorkflowDraft = {
			id: payload.id,
			kind: 'track-enrichment',
			draftRevision: payload.draftRevision,
			updatedAt: payload.updatedAt,
			payload
		}
		const row = encodeBrowserWorkflowDraftRow(identity, draft)

		expect(row.draftRevision).toBe(3)
		expect(row).toMatchObject({
			envelopeVersion: 1,
			workspaceId: identity.workspaceId,
			repositoryId: identity.repositoryId
		})
		expect(
			decodeBrowserWorkflowDraft(
				decodeBrowserWorkflowDraftRow(
					row,
					identity.workspaceId,
					identity.repositoryId
				)
			)
		).toEqual(draft)
		const driftedRow = decodeBrowserWorkflowDraftRow(
			{ ...row, draftRevision: row.draftRevision + 1 },
			identity.workspaceId,
			identity.repositoryId
		)
		expect(decodeBrowserWorkflowDraftReadState(driftedRow)).toMatchObject({
			status: 'invalid',
			metadata: { draftRevision: row.draftRevision + 1 }
		})
		expectCodecPath(
			() => decodeBrowserWorkflowDraft(driftedRow),
			'/draft/serializedPayload'
		)
		const incompatibleRow = decodeBrowserWorkflowDraftRow(
			{
				...row,
				serializedPayload: JSON.stringify({
					...payload,
					schemaVersion: 999
				})
			},
			identity.workspaceId,
			identity.repositoryId
		)
		expect(decodeBrowserWorkflowDraftReadState(incompatibleRow)).toMatchObject({
			status: 'incompatible',
			schemaVersion: 999,
			reason: 'future-schema',
			metadata: { id: draft.id }
		})
		expect(
			decodeBrowserWorkflowDraftReadState({
				...row,
				serializedPayload: '{'
			})
		).toMatchObject({ status: 'invalid', metadata: { id: draft.id } })

		const unsafePayload = structuredClone(payload)
		unsafePayload.observations[0]!.locationHint = '/Users/example/Music/a.wav'
		expectCodecPath(
			() =>
				encodeBrowserWorkflowDraftRow(identity, {
					...draft,
					payload: unsafePayload
				}),
			'/draft/payload'
		)
	})

	it('strictly binds lease rows while redacting owner capabilities', () => {
		const identity = {
			workspaceId: 'workspace-a',
			repositoryId: 'repository-a'
		}
		const ownerToken = 'owner-capability-secret'
		const row = encodeBrowserDraftLeaseRow(identity, 'draft-a', ownerToken, {
			leaseRevision: 2,
			acquiredAt: NOW,
			renewedAt: '2026-07-23T00:00:20.000Z',
			expiresAt: '2026-07-23T00:01:20.000Z'
		})
		expect(row.ownerToken).toBe(ownerToken)
		expect(decodeBrowserDraftLease(row)).toEqual({
			leaseRevision: 2,
			acquiredAt: NOW,
			renewedAt: '2026-07-23T00:00:20.000Z',
			expiresAt: '2026-07-23T00:01:20.000Z'
		})
		expect(decodeBrowserDraftLease(row)).not.toHaveProperty('ownerToken')
		expect(encodeBrowserDraftLeaseTombstone(identity, 'draft-a', 3)).toEqual({
			workspaceId: identity.workspaceId,
			repositoryId: identity.repositoryId,
			draftId: 'draft-a',
			ownerToken: null,
			leaseRevision: 3,
			acquiredAt: null,
			renewedAt: null,
			expiresAt: null
		})
		expectCodecPath(
			() =>
				decodeBrowserDraftLeaseRow(
					{ ...row, repositoryId: 'repository-b' },
					identity,
					'draft-a'
				),
			'/draftLease/identity'
		)
		expectCodecPath(
			() =>
				decodeBrowserDraftLeaseRow(
					{ ...row, expiresAt: row.renewedAt },
					identity,
					'draft-a'
				),
			'/draftLease/expiresAt'
		)
	})

	it('strictly binds device-draft revisions independently of library revisions', () => {
		const identity = {
			workspaceId: 'cloud-workspace-a',
			repositoryId: 'cloud-repository-a'
		}
		const state = {
			...identity,
			deviceRevision: 4,
			createdAt: NOW,
			updatedAt: '2026-07-23T00:01:00.000Z'
		}
		expect(decodeBrowserDeviceDraftRepository(state, identity)).toEqual(state)
		expectCodecPath(
			() =>
				decodeBrowserDeviceDraftRepository(
					{ ...state, repositoryId: 'other-repository' },
					identity
				),
			'/deviceDraftRepository/identity'
		)
		expectCodecPath(
			() =>
				decodeBrowserDeviceDraftRepository(
					{ ...state, createdAt: '2026-07-23T00:02:00.000Z' },
					identity
				),
			'/deviceDraftRepository/updatedAt'
		)
	})

	it('strictly decodes versioned commit invalidations', () => {
		const message: BrowserRepositoryChange = {
			protocolVersion: BROWSER_LIBRARY_BROADCAST_PROTOCOL_VERSION,
			eventId: 'event-a',
			senderId: 'sender-a',
			type: 'commit',
			workspaceId: 'workspace-a',
			repositoryId: 'repository-a',
			catalogRevision: 1,
			repositoryRevision: 3,
			contentRevision: 2,
			committedAt: NOW,
			invalidations: [{ entity: 'records', ids: ['record-a'] }]
		}

		expect(decodeBrowserRepositoryChange(message)).toEqual(message)
		expect(
			decodeBrowserRepositoryChange({
				...message,
				workspaceId: null,
				repositoryId: null
			})
		).toEqual({ ...message, workspaceId: null, repositoryId: null })
		expectCodecPath(
			() =>
				decodeBrowserRepositoryChange({
					...message,
					workspaceId: null
				}),
			'/broadcast/repositoryId'
		)
		expectCodecPath(
			() =>
				decodeBrowserRepositoryChange({
					...message,
					protocolVersion: 1
				}),
			'/broadcast/protocolVersion'
		)
		expectCodecPath(
			() =>
				decodeBrowserRepositoryChange({
					...message,
					protocolVersion: BROWSER_LIBRARY_BROADCAST_PROTOCOL_VERSION + 1
				}),
			'/broadcast/protocolVersion'
		)
	})
})
