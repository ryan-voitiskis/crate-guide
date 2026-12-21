import type { TrackEnrichmentDraftPartialOutcome } from '~/types/trackEnrichmentDraft'
import type {
	TrackBatchIssueCode,
	TrackBatchUpdateOutcome,
	TrackBatchUpdateResult
} from '~~/shared/types/trackUpdates'

export type TrackEnrichmentDraftBatchBinding = {
	intentKind: TrackEnrichmentDraftPartialOutcome['intentKind']
	sourceFingerprint: string
	targetTrackId: string
	requested: {
		bpm: boolean
		keyMode: boolean
	}
}

export type TrackEnrichmentDraftOutcomeDisposition =
	'done' | 'retry' | 'rematch' | 'review'

export class TrackEnrichmentDraftOutcomeMappingError extends Error {
	constructor(
		public readonly code:
			| 'duplicate-binding'
			| 'invalid-binding'
			| 'duplicate-result'
			| 'missing-result'
			| 'result-target-mismatch'
			| 'result-status-mismatch'
	) {
		super(`Unable to map track enrichment batch outcome: ${code}`)
		this.name = 'TrackEnrichmentDraftOutcomeMappingError'
	}
}

type FailedOutcomeClassification = Pick<
	TrackEnrichmentDraftPartialOutcome,
	'status' | 'failureCode'
>

type FailedStatus = Extract<
	TrackBatchUpdateResult,
	{ success: false }
>['status']
const invalid = { status: 'failed', failureCode: 'invalid' } as const
const unknownRequest = {
	status: 'unknown',
	failureCode: 'request-unknown'
} as const

// A null entry validates an explicit stop marker without recording an attempt.
// An absent entry means the status and issue code are inconsistent.
const OUTCOME_BY_ISSUE: Record<
	TrackBatchIssueCode,
	Partial<Record<FailedStatus, FailedOutcomeClassification | null>>
> = {
	account_replaced: { unattempted: null },
	duplicate_track_id: { invalid },
	invalid_audio_features: { invalid },
	invalid_item: { invalid },
	item_too_large: { invalid },
	invalid_response: { invalid: unknownRequest, unknown: unknownRequest },
	not_found: { not_found: { status: 'failed', failureCode: 'not-found' } },
	prior_chunk_unknown: { unattempted: null },
	receipt_capacity: {
		invalid: { status: 'failed', failureCode: 'capacity' },
		unattempted: null
	},
	request_unknown: { unknown: unknownRequest },
	stale_revision: { stale: { status: 'failed', failureCode: 'conflict' } },
	update_rejected: { invalid }
}

function mapResult(
	binding: TrackEnrichmentDraftBatchBinding,
	result: TrackBatchUpdateResult,
	attemptedAt: string
): TrackEnrichmentDraftPartialOutcome | null {
	if (result.id !== binding.targetTrackId) {
		throw new TrackEnrichmentDraftOutcomeMappingError('result-target-mismatch')
	}

	if (result.success) {
		return {
			intentKind: binding.intentKind,
			sourceFingerprint: binding.sourceFingerprint,
			targetTrackId: binding.targetTrackId,
			status: 'succeeded',
			applied: {
				bpm: binding.requested.bpm,
				keyMode: binding.requested.keyMode
			},
			attemptedAt,
			failureCode: null
		}
	}

	const classification = OUTCOME_BY_ISSUE[result.issue.code]?.[result.status]
	if (classification === undefined) {
		throw new TrackEnrichmentDraftOutcomeMappingError('result-status-mismatch')
	}
	if (classification === null) return null
	return {
		intentKind: binding.intentKind,
		sourceFingerprint: binding.sourceFingerprint,
		targetTrackId: binding.targetTrackId,
		status: classification.status,
		applied: { bpm: false, keyMode: false },
		attemptedAt,
		failureCode: classification.failureCode
	}
}

/**
 * Validate all results, but only persist attempted writes. An unattempted
 * binding must retain its previous outcome, if any, across a later retry.
 */
export function mapTrackEnrichmentDraftBatchOutcome(input: {
	bindings: readonly TrackEnrichmentDraftBatchBinding[]
	outcome: TrackBatchUpdateOutcome
	attemptedAt: string
}): TrackEnrichmentDraftPartialOutcome[] {
	const bindingByTarget = new Map<string, TrackEnrichmentDraftBatchBinding>()
	const boundSources = new Set<string>()
	for (const binding of input.bindings) {
		if (
			bindingByTarget.has(binding.targetTrackId) ||
			boundSources.has(binding.sourceFingerprint)
		) {
			throw new TrackEnrichmentDraftOutcomeMappingError('duplicate-binding')
		}
		const requestsValues = binding.requested.bpm || binding.requested.keyMode
		if (
			(binding.intentKind === 'fill-empty-fields' && !requestsValues) ||
			(binding.intentKind === 'evidence-only' && requestsValues)
		) {
			throw new TrackEnrichmentDraftOutcomeMappingError('invalid-binding')
		}
		bindingByTarget.set(binding.targetTrackId, binding)
		boundSources.add(binding.sourceFingerprint)
	}

	const outcomeByTarget = new Map<
		string,
		TrackEnrichmentDraftPartialOutcome | null
	>()
	for (const result of input.outcome.results) {
		if (outcomeByTarget.has(result.id)) {
			throw new TrackEnrichmentDraftOutcomeMappingError('duplicate-result')
		}
		const binding = bindingByTarget.get(result.id)
		if (!binding) {
			throw new TrackEnrichmentDraftOutcomeMappingError(
				'result-target-mismatch'
			)
		}
		outcomeByTarget.set(
			result.id,
			mapResult(binding, result, input.attemptedAt)
		)
	}

	if (
		!input.outcome.cancelled &&
		outcomeByTarget.size !== input.bindings.length
	) {
		throw new TrackEnrichmentDraftOutcomeMappingError('missing-result')
	}

	return input.bindings.flatMap((binding) => {
		const outcome = outcomeByTarget.get(binding.targetTrackId)
		return outcome ? [outcome] : []
	})
}

export function getTrackEnrichmentDraftOutcomeDisposition(
	outcome: TrackEnrichmentDraftPartialOutcome
): TrackEnrichmentDraftOutcomeDisposition {
	if (outcome.status === 'succeeded') return 'done'
	if (outcome.status === 'unknown') return 'review'
	if (
		outcome.failureCode === 'offline' ||
		outcome.failureCode === 'transport' ||
		outcome.failureCode === 'capacity'
	) {
		return 'retry'
	}
	if (
		outcome.failureCode === 'conflict' ||
		outcome.failureCode === 'not-found' ||
		outcome.failureCode === 'workspace-changed'
	) {
		return 'rematch'
	}
	return 'review'
}
