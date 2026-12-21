import type { LocalAudioTrackSource } from '~/types/localAudio'
import type {
	TrackEnrichmentDraft,
	TrackEnrichmentDraftDecision,
	TrackEnrichmentDraftObservation,
	TrackEnrichmentDraftPartialOutcome,
	TrackEnrichmentDraftProposal,
	TrackEnrichmentDraftUiState
} from '~/types/trackEnrichmentDraft'
import type { TrackEvidenceSourceKey } from '~~/shared/types/audioFeatures'
import type { Track } from '~~/shared/types/supabase'
import { type RekordboxXmlTrack, toRekordboxXmlSource } from './rekordboxXml'
import {
	buildTrackEnrichmentRowsAsync,
	canStageTrackEnrichmentRow
} from './trackEnrichment'
import {
	encodeTrackEnrichmentDraft,
	getCurrentTrackEnrichmentDraftVersions
} from './trackEnrichmentDraftCodec'
import { createTrackEnrichmentCurrentEvidenceFingerprint } from './trackEnrichmentDraftEvidencePrecondition'
import {
	createLocalAudioDraftObservationSet,
	createRekordboxDraftObservationSet
} from './trackEnrichmentDraftFingerprint'
import {
	type TrackEnrichmentDraftOutcomeDisposition,
	getTrackEnrichmentDraftOutcomeDisposition
} from './trackEnrichmentDraftOutcome'
import {
	type TrackEnrichmentDraftCompatibility,
	type TrackEnrichmentDraftResumeClassification,
	type TrackEnrichmentDraftResumeSummary,
	type TrackEnrichmentDraftSnapshotMigrator,
	decideTrackEnrichmentDraftCompatibility,
	decideTrackEnrichmentDraftDecisionResume,
	summarizeTrackEnrichmentDraftResume
} from './trackEnrichmentDraftResume'
import type {
	EnrichmentRecord,
	EnrichmentRow,
	EnrichmentSource
} from './trackEnrichmentTypes'
import { decodeTrackEvidence } from './trackEvidenceCodec'
import { createTrackEvidenceObservationId } from './trackEvidenceObservationId'

export type TrackEnrichmentDraftHydratedDecision = {
	sourceFingerprint: string | null
	targetTrackId: string | null
	rowId: string | null
	classification: TrackEnrichmentDraftResumeClassification
	staged: boolean
	outcomeDisposition: TrackEnrichmentDraftOutcomeDisposition | null
}

export type TrackEnrichmentDraftHydratedOutcome = {
	sourceFingerprint: string
	targetTrackId: string
	rowId: string | null
	storedStatus: TrackEnrichmentDraftPartialOutcome['status']
	failureCode: TrackEnrichmentDraftPartialOutcome['failureCode']
	applied: TrackEnrichmentDraftPartialOutcome['applied']
	disposition: TrackEnrichmentDraftOutcomeDisposition
}

export type TrackEnrichmentDraftHydrationReady = {
	status: 'ready'
	compatibility: TrackEnrichmentDraftCompatibility
	rows: EnrichmentRow[]
	stagedRowIds: string[]
	doneRowIds: string[]
	changedRowIds: string[]
	dropped: TrackEnrichmentDraftHydratedDecision[]
	decisions: TrackEnrichmentDraftHydratedDecision[]
	outcomes: TrackEnrichmentDraftHydratedOutcome[]
	summary: TrackEnrichmentDraftResumeSummary
	ui: TrackEnrichmentDraftUiState
}

export type TrackEnrichmentDraftHydrationRecovery = {
	status: 'reimport' | 'reconnect'
	compatibility: TrackEnrichmentDraftCompatibility
	ui: TrackEnrichmentDraftUiState
}

export type TrackEnrichmentDraftHydrationResult =
	TrackEnrichmentDraftHydrationReady | TrackEnrichmentDraftHydrationRecovery

export class TrackEnrichmentDraftHydrationError extends Error {
	constructor(
		public readonly code:
			| 'invalid-migrated-snapshot'
			| 'source-identity-mismatch'
			| 'proposal-mismatch'
			| 'duplicate-outcome',
		options?: ErrorOptions
	) {
		super(`Unable to hydrate track enrichment draft: ${code}`, options)
		this.name = 'TrackEnrichmentDraftHydrationError'
	}
}

function cloneUi(ui: TrackEnrichmentDraftUiState): TrackEnrichmentDraftUiState {
	return {
		filter: ui.filter,
		sortKey: ui.sortKey,
		sortDirection: ui.sortDirection,
		density: ui.density,
		anchorSourceFingerprint: ui.anchorSourceFingerprint
	}
}

function proposalFromRow(row: EnrichmentRow): TrackEnrichmentDraftProposal {
	return {
		bpm:
			row.proposedBpm !== null && row.proposedBpmSource !== null
				? { value: row.proposedBpm, source: row.proposedBpmSource }
				: null,
		keyMode:
			row.proposedKey !== null &&
			row.proposedMode !== null &&
			row.proposedKeyModeSource !== null
				? {
						key: row.proposedKey,
						mode: row.proposedMode,
						source: row.proposedKeyModeSource
					}
				: null
	}
}

function proposalsEqual(
	left: TrackEnrichmentDraftProposal,
	right: TrackEnrichmentDraftProposal
): boolean {
	return (
		left.bpm?.value === right.bpm?.value &&
		left.bpm?.source === right.bpm?.source &&
		left.keyMode?.key === right.keyMode?.key &&
		left.keyMode?.mode === right.keyMode?.mode &&
		left.keyMode?.source === right.keyMode?.source
	)
}

function outcomeBindingKey(sourceFingerprint: string, targetTrackId: string) {
	return `${sourceFingerprint}\n${targetTrackId}`
}

function hasExactAppliedMarker(input: {
	track: Track
	field: 'bpm' | 'keyMode'
	source: NonNullable<TrackEnrichmentDraftProposal['bpm']>['source']
	attemptedAt: string
}): boolean {
	const audioFeatures: unknown = input.track.audio_features
	if (
		!audioFeatures ||
		typeof audioFeatures !== 'object' ||
		Array.isArray(audioFeatures)
	) {
		return false
	}
	const audioFeaturesRecord = audioFeatures as Record<string, unknown>
	if (audioFeaturesRecord.version !== 1) return false
	const applied = audioFeaturesRecord.applied
	if (!applied || typeof applied !== 'object' || Array.isArray(applied)) {
		return false
	}
	const marker = (applied as Record<string, unknown>)[input.field]
	if (!marker || typeof marker !== 'object' || Array.isArray(marker)) {
		return false
	}
	const markerRecord = marker as Record<string, unknown>
	return (
		markerRecord.source === input.source &&
		markerRecord.appliedAt === input.attemptedAt
	)
}

// Equality-only key (never persisted or hashed). Kept on localeCompare key
// order rather than canonicalJson()'s code-unit order so behaviour is unchanged.
function canonicalizeEvidenceValue(value: unknown): string {
	if (value === null || typeof value !== 'object') return JSON.stringify(value)
	if (Array.isArray(value)) {
		return `[${value.map(canonicalizeEvidenceValue).join(',')}]`
	}
	return `{${Object.entries(value as Record<string, unknown>)
		.sort(([left], [right]) => left.localeCompare(right))
		.map(
			([key, nested]) =>
				`${JSON.stringify(key)}:${canonicalizeEvidenceValue(nested)}`
		)
		.join(',')}}`
}

function exactEvidenceValue(left: unknown, right: unknown): boolean {
	return canonicalizeEvidenceValue(left) === canonicalizeEvidenceValue(right)
}

async function getExactV2AuthoredObservationIds(input: {
	track: Track
	row: EnrichmentRow
	sourceLabel: string
	matcherPolicyVersion: string
	attemptedAt: string
}): Promise<Map<TrackEvidenceSourceKey, string> | null> {
	const decoded = decodeTrackEvidence(input.track.audio_features)
	if (
		!decoded.ok ||
		decoded.sourceVersion !== 2 ||
		decoded.evidence.origin !== 'v2'
	) {
		return null
	}
	const expectedMatch = {
		confidence: input.row.confidence,
		score: input.row.score,
		reasons: input.row.reasons,
		warnings: input.row.warnings,
		matcherPolicyVersion: input.matcherPolicyVersion
	}
	const expectedSources = new Map<TrackEvidenceSourceKey, unknown>()
	if (input.row.source.sourceType === 'rekordboxXml') {
		const { importedAt: _importedAt, ...rekordboxData } = toRekordboxXmlSource(
			input.row.source,
			input.sourceLabel,
			input.attemptedAt
		)
		void _importedAt
		expectedSources.set('rekordboxXml', {
			...rekordboxData,
			rekordboxTrackId: input.row.source.trackId
		})
	} else {
		const source = input.row.source
		expectedSources.set('embeddedTags', {
			fileName: source.fileName,
			locationHint: source.locationHint,
			fileSize: source.fileSize,
			lastModified: source.lastModified,
			title: source.tags.title,
			artist: source.tags.artist,
			album: source.tags.album,
			genres: source.tags.genres,
			durationSeconds: source.tags.durationSeconds,
			bpm: source.tags.bpm,
			key: source.tags.key
		})
		if (source.analysis) {
			expectedSources.set('essentiaBrowser', source.analysis)
		}
	}

	const observationIds = new Map<TrackEvidenceSourceKey, string>()
	for (const [sourceKey, expectedData] of expectedSources) {
		const observation = decoded.evidence.sources[sourceKey]
		if (
			!observation ||
			observation.kind !== 'observation' ||
			observation.observedAt !== input.attemptedAt ||
			!exactEvidenceValue(observation.match, expectedMatch) ||
			!exactEvidenceValue(observation.data, expectedData)
		) {
			return null
		}
		const expectedObservationId = await createTrackEvidenceObservationId(
			sourceKey,
			{
				observedAt: input.attemptedAt,
				match: expectedMatch,
				data: expectedData
			}
		)
		if (observation.observationId !== expectedObservationId) return null
		observationIds.set(sourceKey, observation.observationId)
	}
	return observationIds
}

async function classifyHydratedOutcome(input: {
	outcome: TrackEnrichmentDraftPartialOutcome
	decision: TrackEnrichmentDraftDecision | null
	storedObservation: TrackEnrichmentDraftObservation | null
	currentObservation: TrackEnrichmentDraftObservation | null
	row: EnrichmentRow | null
	sourceLabel: string
	matcherPolicyVersion: string
}): Promise<TrackEnrichmentDraftOutcomeDisposition> {
	if (input.outcome.status !== 'succeeded') {
		return getTrackEnrichmentDraftOutcomeDisposition(input.outcome)
	}

	const { decision, storedObservation, currentObservation, row } = input
	if (input.outcome.intentKind === 'evidence-only') {
		if (
			decision?.kind !== 'evidence-only' ||
			!storedObservation ||
			!currentObservation ||
			!row?.track ||
			row.track.id !== input.outcome.targetTrackId ||
			decision.sourceBinding.sourceFingerprint !==
				input.outcome.sourceFingerprint ||
			decision.targetBinding.trackId !== input.outcome.targetTrackId ||
			currentObservation.sourceSnapshotId !==
				decision.sourceBinding.sourceSnapshotId ||
			currentObservation.sourceFingerprint !==
				decision.sourceBinding.sourceFingerprint ||
			currentObservation.observationFingerprint !==
				decision.sourceBinding.observationFingerprint
		) {
			return 'rematch'
		}
		return (await getExactV2AuthoredObservationIds({
			track: row.track,
			row,
			sourceLabel: input.sourceLabel,
			matcherPolicyVersion: input.matcherPolicyVersion,
			attemptedAt: input.outcome.attemptedAt
		}))
			? 'done'
			: 'review'
	}
	if (
		decision?.kind !== 'fill-empty-fields' ||
		!storedObservation ||
		!currentObservation ||
		!row ||
		row.track?.id !== input.outcome.targetTrackId ||
		decision.sourceBinding.sourceFingerprint !==
			input.outcome.sourceFingerprint ||
		decision.targetBinding.trackId !== input.outcome.targetTrackId ||
		currentObservation.sourceFingerprint !==
			decision.sourceBinding.sourceFingerprint ||
		currentObservation.observationFingerprint !==
			decision.sourceBinding.observationFingerprint ||
		!proposalsEqual(decision.proposalBinding, currentObservation.proposal) ||
		!proposalsEqual(decision.proposalBinding, proposalFromRow(row))
	) {
		return 'rematch'
	}

	const expectedApplied = {
		bpm:
			decision.preconditionBinding.bpmMustBeNull &&
			decision.proposalBinding.bpm !== null,
		keyMode:
			decision.preconditionBinding.keyModeMustBeNull &&
			decision.proposalBinding.keyMode !== null
	}
	if (
		(!expectedApplied.bpm && !expectedApplied.keyMode) ||
		input.outcome.applied.bpm !== expectedApplied.bpm ||
		input.outcome.applied.keyMode !== expectedApplied.keyMode
	) {
		return 'review'
	}
	if (
		(expectedApplied.bpm &&
			row.track.bpm !== decision.proposalBinding.bpm?.value) ||
		(expectedApplied.keyMode &&
			(row.track.key !== decision.proposalBinding.keyMode?.key ||
				row.track.mode !== decision.proposalBinding.keyMode?.mode))
	) {
		return 'review'
	}

	if (row.track.audio_features?.version === 2) {
		const observationIds = await getExactV2AuthoredObservationIds({
			track: row.track,
			row,
			sourceLabel: input.sourceLabel,
			matcherPolicyVersion: input.matcherPolicyVersion,
			attemptedAt: input.outcome.attemptedAt
		})
		const decoded = decodeTrackEvidence(row.track.audio_features)
		if (!observationIds || !decoded.ok || decoded.evidence.origin !== 'v2') {
			return 'review'
		}
		const bpmApplication = decoded.evidence.applied.bpm
		const keyModeApplication = decoded.evidence.applied.keyMode
		if (
			(expectedApplied.bpm &&
				(!bpmApplication ||
					bpmApplication.source !== decision.proposalBinding.bpm!.source ||
					bpmApplication.observationId !==
						observationIds.get(decision.proposalBinding.bpm!.source) ||
					bpmApplication.value !== decision.proposalBinding.bpm!.value ||
					bpmApplication.appliedAt !== input.outcome.attemptedAt)) ||
			(expectedApplied.keyMode &&
				(!keyModeApplication ||
					keyModeApplication.source !==
						decision.proposalBinding.keyMode!.source ||
					keyModeApplication.observationId !==
						observationIds.get(decision.proposalBinding.keyMode!.source) ||
					keyModeApplication.value.key !==
						decision.proposalBinding.keyMode!.key ||
					keyModeApplication.value.mode !==
						decision.proposalBinding.keyMode!.mode ||
					keyModeApplication.appliedAt !== input.outcome.attemptedAt))
		) {
			return 'review'
		}
		return 'done'
	}

	if (
		(expectedApplied.bpm &&
			!hasExactAppliedMarker({
				track: row.track,
				field: 'bpm',
				source: decision.proposalBinding.bpm!.source,
				attemptedAt: input.outcome.attemptedAt
			})) ||
		(expectedApplied.keyMode &&
			!hasExactAppliedMarker({
				track: row.track,
				field: 'keyMode',
				source: decision.proposalBinding.keyMode!.source,
				attemptedAt: input.outcome.attemptedAt
			}))
	) {
		return 'review'
	}

	return 'done'
}

function xmlSourceFromObservation(
	observation: TrackEnrichmentDraftObservation
): RekordboxXmlTrack {
	if (observation.evidence.kind !== 'rekordboxXml') {
		throw new TrackEnrichmentDraftHydrationError('source-identity-mismatch')
	}
	const source = observation.evidence.source
	return {
		sourceType: 'rekordboxXml',
		index: observation.ordinal,
		trackId: observation.evidence.trackId,
		name: source.name,
		artist: source.artist,
		album: source.album,
		genre: source.genre,
		kind: source.kind,
		totalTimeSeconds: source.totalTimeSeconds,
		year: source.year,
		averageBpm: source.averageBpm,
		dateAdded: source.dateAdded,
		bitRate: source.bitRate,
		sampleRate: source.sampleRate,
		comments: source.comments,
		playCount: source.playCount,
		rating: source.rating,
		location: null,
		locationHint: source.locationHint,
		remixer: source.remixer,
		tonality: source.tonality,
		parsedKey: source.parsedKey,
		parsedMode: source.parsedMode,
		label: source.label,
		warnings: [...observation.warnings]
	}
}

function localSourceFromObservation(
	observation: TrackEnrichmentDraftObservation
): LocalAudioTrackSource {
	if (observation.evidence.kind !== 'localAudio') {
		throw new TrackEnrichmentDraftHydrationError('source-identity-mismatch')
	}
	const evidence = observation.evidence
	const source = evidence.source

	return {
		sourceType: 'localAudio',
		index: observation.ordinal,
		name: source.name,
		artist: source.artist,
		album: source.album,
		genre: source.genre,
		locationHint: source.locationHint,
		totalTimeSeconds: source.totalTimeSeconds,
		averageBpm: source.averageBpm,
		tonality: source.tonality,
		parsedKey: source.parsedKey,
		parsedMode: source.parsedMode,
		warnings: [...observation.warnings],
		fileName: source.fileName,
		fileSize: source.fileSize,
		lastModified: source.lastModified,
		tags: {
			...source.tags,
			genres: [...source.tags.genres]
		},
		analysis: source.analysis
			? {
					...source.analysis,
					bpmEstimates: [...source.analysis.bpmEstimates],
					warnings: [...source.analysis.warnings]
				}
			: null,
		bpmSource: source.bpmSource,
		keyModeSource: source.keyModeSource,
		requiresManualReview: source.requiresManualReview
	}
}

async function reconstructAndVerifySources(input: {
	kind: TrackEnrichmentDraft['source']['kind']
	datasetFingerprint: string
	observations: readonly TrackEnrichmentDraftObservation[]
}): Promise<EnrichmentSource[]> {
	const observations = [...input.observations].sort(
		(left, right) => left.ordinal - right.ordinal
	)
	if (
		observations.some((observation, index) => observation.ordinal !== index)
	) {
		throw new TrackEnrichmentDraftHydrationError('source-identity-mismatch')
	}

	const sources: EnrichmentSource[] =
		input.kind === 'rekordboxXml'
			? observations.map(xmlSourceFromObservation)
			: observations.map(localSourceFromObservation)
	const rebuilt =
		input.kind === 'rekordboxXml'
			? await createRekordboxDraftObservationSet(sources as RekordboxXmlTrack[])
			: await createLocalAudioDraftObservationSet(
					sources as LocalAudioTrackSource[]
				)

	if (
		rebuilt.datasetFingerprint !== input.datasetFingerprint ||
		rebuilt.observations.length !== observations.length ||
		rebuilt.observations.some((observation, index) => {
			const expected = observations[index]
			return (
				!expected ||
				observation.sourceSnapshotId !== expected.sourceSnapshotId ||
				observation.sourceFingerprint !== expected.sourceFingerprint ||
				observation.observationFingerprint !==
					expected.observationFingerprint ||
				!proposalsEqual(observation.proposal, expected.proposal)
			)
		})
	) {
		throw new TrackEnrichmentDraftHydrationError('source-identity-mismatch')
	}
	return sources
}

async function currentSnapshot(input: {
	draft: TrackEnrichmentDraft
	compatibility: TrackEnrichmentDraftCompatibility
}): Promise<{
	datasetFingerprint: string
	observations: TrackEnrichmentDraftObservation[]
}> {
	if (!input.compatibility.migrator) {
		return {
			datasetFingerprint: input.draft.source.datasetFingerprint,
			observations: input.draft.observations.map((observation) =>
				structuredClone(observation)
			)
		}
	}

	let migrated: {
		datasetFingerprint: string
		observations: TrackEnrichmentDraftObservation[]
	}
	try {
		migrated = await input.compatibility.migrator.migrate({
			datasetFingerprint: input.draft.source.datasetFingerprint,
			observations: input.draft.observations
		})
		const validationDraft: TrackEnrichmentDraft = {
			...structuredClone(input.draft),
			versions: getCurrentTrackEnrichmentDraftVersions(input.draft.source.kind),
			source: {
				...input.draft.source,
				datasetFingerprint: migrated.datasetFingerprint
			},
			observations: migrated.observations,
			decisions: [],
			partialOutcomes: [],
			ui: { ...input.draft.ui, anchorSourceFingerprint: null }
		}
		encodeTrackEnrichmentDraft(validationDraft)
	} catch (error) {
		throw new TrackEnrichmentDraftHydrationError('invalid-migrated-snapshot', {
			cause: error
		})
	}
	return {
		datasetFingerprint: migrated.datasetFingerprint,
		observations: migrated.observations.map((observation) =>
			structuredClone(observation)
		)
	}
}

const DROPPED_CLASSIFICATIONS =
	new Set<TrackEnrichmentDraftResumeClassification>([
		'unknown-intent',
		'source-missing',
		'target-deleted',
		'no-longer-matching'
	])

const RESUMED_OUTCOME_ERRORS = {
	review: 'Check the current track and evidence before retrying this update.',
	rematch: 'Check the refreshed match before retrying this update.',
	retry: 'The earlier update failed. Review the changes and try again.'
}

export async function hydrateTrackEnrichmentDraft(input: {
	draft: TrackEnrichmentDraft
	tracks: readonly Track[]
	records: readonly EnrichmentRecord[]
	migrators?: readonly TrackEnrichmentDraftSnapshotMigrator[]
	onProgress?: (completed: number, total: number) => void
}): Promise<TrackEnrichmentDraftHydrationResult> {
	// Hydration is a trust boundary too: callers may have bypassed the decoder
	// by constructing an in-memory value with hidden runtime fields.
	const draft = JSON.parse(
		encodeTrackEnrichmentDraft(input.draft)
	) as TrackEnrichmentDraft
	const currentVersions = getCurrentTrackEnrichmentDraftVersions(
		draft.source.kind
	)
	const compatibility = decideTrackEnrichmentDraftCompatibility({
		sourceKind: draft.source.kind,
		stored: draft.versions,
		current: currentVersions,
		migrators: input.migrators
	})
	const ui = cloneUi(draft.ui)
	if (
		compatibility.action === 'reimport' ||
		compatibility.action === 'reconnect'
	) {
		return { status: compatibility.action, compatibility, ui }
	}

	const snapshot = await currentSnapshot({ draft, compatibility })
	const sources = await reconstructAndVerifySources({
		kind: draft.source.kind,
		datasetFingerprint: snapshot.datasetFingerprint,
		observations: snapshot.observations
	})
	const rows = (
		await buildTrackEnrichmentRowsAsync({
			sources,
			tracks: [...input.tracks],
			records: [...input.records],
			onProgress: input.onProgress
		})
	).map((row) => ({ ...row, defaultStaged: false }))

	const storedObservationByBinding = new Map(
		draft.observations.map((observation) => [
			`${observation.sourceFingerprint}\n${observation.observationFingerprint}`,
			observation
		])
	)
	const currentObservationBySnapshotId = new Map(
		snapshot.observations.map((observation) => [
			observation.sourceSnapshotId,
			observation
		])
	)
	const rowByOrdinal = new Map(rows.map((row) => [row.source.index, row]))
	const currentTrackById = new Map(
		input.tracks.map((track) => [track.id, track])
	)
	const currentEvidenceFingerprintByTrackId = new Map<
		string,
		Promise<string | null>
	>()
	const currentEvidenceFingerprint = (track: Track) => {
		const existing = currentEvidenceFingerprintByTrackId.get(track.id)
		if (existing) return existing
		const fingerprint = createTrackEnrichmentCurrentEvidenceFingerprint(
			track.audio_features
		)
		currentEvidenceFingerprintByTrackId.set(track.id, fingerprint)
		return fingerprint
	}
	const decisionByOutcomeBinding = new Map(
		draft.decisions.flatMap((decision) =>
			decision.kind !== 'unknown'
				? [
						[
							outcomeBindingKey(
								decision.sourceBinding.sourceFingerprint,
								decision.targetBinding.trackId
							),
							decision
						] as const
					]
				: []
		)
	)
	const hydratedOutcomeByBinding = new Map<
		string,
		TrackEnrichmentDraftHydratedOutcome
	>()
	for (const outcome of draft.partialOutcomes) {
		const binding = outcomeBindingKey(
			outcome.sourceFingerprint,
			outcome.targetTrackId
		)
		if (hydratedOutcomeByBinding.has(binding)) {
			throw new TrackEnrichmentDraftHydrationError('duplicate-outcome')
		}
		const decision = decisionByOutcomeBinding.get(binding) ?? null
		const storedObservation = decision
			? (storedObservationByBinding.get(
					`${decision.sourceBinding.sourceFingerprint}\n${decision.sourceBinding.observationFingerprint}`
				) ?? null)
			: null
		const observation = storedObservation
			? (currentObservationBySnapshotId.get(
					storedObservation.sourceSnapshotId
				) ?? null)
			: null
		const row = observation
			? (rowByOrdinal.get(observation.ordinal) ?? null)
			: null
		const disposition = await classifyHydratedOutcome({
			outcome,
			decision,
			storedObservation,
			currentObservation: observation,
			row,
			sourceLabel: draft.source.label,
			matcherPolicyVersion: draft.versions.matcherPolicyVersion
		})
		// Restore unresolved attempts for completion checks and Needs review,
		// without transferring an error to a different match or blocking a retry.
		if (row?.track?.id === outcome.targetTrackId) {
			if (disposition === 'done') {
				row.applied = true
			} else {
				row.error =
					row.stagingBlockedReason ?? RESUMED_OUTCOME_ERRORS[disposition]
			}
		}
		hydratedOutcomeByBinding.set(binding, {
			sourceFingerprint: outcome.sourceFingerprint,
			targetTrackId: outcome.targetTrackId,
			rowId: row?.id ?? null,
			storedStatus: outcome.status,
			failureCode: outcome.failureCode,
			applied: { ...outcome.applied },
			disposition
		})
	}

	const resumeDecisions = await Promise.all(
		draft.decisions.map(async (decision) => {
			const storedObservation = decision.sourceBinding
				? (storedObservationByBinding.get(
						`${decision.sourceBinding.sourceFingerprint}\n${decision.sourceBinding.observationFingerprint}`
					) ?? null)
				: null
			const observation = storedObservation
				? (currentObservationBySnapshotId.get(
						storedObservation.sourceSnapshotId
					) ?? null)
				: null
			const row = observation
				? (rowByOrdinal.get(observation.ordinal) ?? null)
				: null
			const currentProposal = row
				? proposalFromRow(row)
				: (observation?.proposal ?? { bpm: null, keyMode: null })
			if (
				row &&
				observation &&
				!proposalsEqual(currentProposal, observation.proposal)
			) {
				throw new TrackEnrichmentDraftHydrationError('proposal-mismatch')
			}
			const targetTrackId =
				decision.kind === 'unknown' ? null : decision.targetBinding.trackId
			const currentTarget = targetTrackId
				? (currentTrackById.get(targetTrackId) ?? null)
				: null
			const result = decideTrackEnrichmentDraftDecisionResume({
				decision,
				currentObservation: observation,
				currentTargetByStoredId: currentTarget
					? {
							id: currentTarget.id,
							updatedAt: currentTarget.updated_at,
							bpm: currentTarget.bpm,
							key: currentTarget.key,
							mode: currentTarget.mode,
							currentEvidenceFingerprint:
								decision.kind === 'evidence-only'
									? await currentEvidenceFingerprint(currentTarget)
									: null
						}
					: null,
				rematchedTargetId: row?.track?.id ?? null,
				currentProposal,
				currentPreconditions: {
					bpmMustBeNull: row?.canFillBpm ?? false,
					keyModeMustBeNull: row?.canFillKeyMode ?? false
				},
				stageable: row
					? decision.kind === 'evidence-only'
						? Boolean(
								row.track &&
								!row.applied &&
								!row.stagingBlockedReason &&
								!row.canFillBpm &&
								!row.canFillKeyMode &&
								row.track.updated_at
							)
						: canStageTrackEnrichmentRow(row)
					: false,
				retentionAllowedByPolicy: compatibility.canRetainStaging
			})
			const outcomeDisposition =
				decision.kind !== 'unknown'
					? (hydratedOutcomeByBinding.get(
							outcomeBindingKey(
								decision.sourceBinding.sourceFingerprint,
								decision.targetBinding.trackId
							)
						)?.disposition ?? null)
					: null
			const staged =
				result.staged &&
				(outcomeDisposition === null || outcomeDisposition === 'retry')
			return {
				result: { ...result, staged },
				value: {
					sourceFingerprint: decision.sourceBinding?.sourceFingerprint ?? null,
					targetTrackId,
					rowId: row?.id ?? null,
					classification: result.classification,
					staged,
					outcomeDisposition
				} satisfies TrackEnrichmentDraftHydratedDecision
			}
		})
	)

	const staged = new Set(
		resumeDecisions.flatMap(({ result, value }) =>
			result.staged && value.rowId ? [value.rowId] : []
		)
	)
	const changed = new Set(
		resumeDecisions.flatMap(({ result, value }) =>
			value.rowId &&
			(value.outcomeDisposition === 'review' ||
				value.outcomeDisposition === 'rematch' ||
				(result.classification !== 'retained' &&
					result.classification !== 'not-staged')) &&
			value.outcomeDisposition !== 'done' &&
			!DROPPED_CLASSIFICATIONS.has(result.classification)
				? [value.rowId]
				: []
		)
	)
	const decisions = resumeDecisions.map(({ value }) => value)
	const outcomes = [...hydratedOutcomeByBinding.values()]
	const done = new Set(
		outcomes.flatMap((outcome) =>
			outcome.disposition === 'done' && outcome.rowId ? [outcome.rowId] : []
		)
	)

	return {
		status: 'ready',
		compatibility,
		rows,
		stagedRowIds: rows.flatMap((row) => (staged.has(row.id) ? [row.id] : [])),
		doneRowIds: rows.flatMap((row) => (done.has(row.id) ? [row.id] : [])),
		changedRowIds: rows.flatMap((row) => (changed.has(row.id) ? [row.id] : [])),
		dropped: decisions.filter((decision) =>
			DROPPED_CLASSIFICATIONS.has(decision.classification)
		),
		decisions,
		outcomes,
		summary: summarizeTrackEnrichmentDraftResume(
			resumeDecisions.map(({ result, value }) =>
				DROPPED_CLASSIFICATIONS.has(result.classification)
					? result
					: value.outcomeDisposition === 'done'
						? { classification: 'not-staged', staged: false }
						: value.outcomeDisposition === 'review' ||
							  value.outcomeDisposition === 'rematch'
							? { classification: 'no-longer-stageable', staged: false }
							: result
			)
		),
		ui
	}
}
