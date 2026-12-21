import type { TrackEnrichmentDraft } from '~/types/trackEnrichmentDraft'

export const BROWSER_LIBRARY_DATABASE_NAME = 'crate-guide-library'
export const BROWSER_LIBRARY_SCHEMA_VERSION = 2
export const BROWSER_LIBRARY_BROADCAST_PROTOCOL_VERSION = 2
export const BROWSER_LIBRARY_REGISTRY_KEY = 'repository'
export const BROWSER_LIBRARY_ACTIVE_WORKSPACE_KEY = 'active-workspace'
export const BROWSER_LIBRARY_BROADCAST_CHANNEL_SUFFIX = 'changes-v1'
export const BROWSER_DRAFT_LEASE_TTL_MS = 60_000
export const BROWSER_DRAFT_LEASE_RENEW_INTERVAL_MS = 20_000
export const BROWSER_WORKFLOW_DRAFT_ENVELOPE_VERSION = 1

export type BrowserStorageHealthCode =
	| 'healthy'
	| 'unavailable'
	| 'quota'
	| 'blocked-upgrade'
	| 'corrupt'
	| 'unknown'

export type BrowserStorageHealth = Readonly<{
	code: BrowserStorageHealthCode
	message: string
	checkedAt: string
}>

export type BrowserStorageEstimateOutcome =
	| Readonly<{
			status: 'available'
			usageBytes: number
			quotaBytes: number
	  }>
	| Readonly<{ status: 'unsupported' | 'error' }>

export type BrowserWorkspaceIdentity = Readonly<{
	workspaceId: string
	repositoryId: string
}>

export type BrowserDeviceDraftReadResult<T> = Readonly<{
	value: T
	deviceRevision: number
}>

export type BrowserDeviceDraftCas = Readonly<{
	deviceRevision: number
	draftRevision: number | null
}>

export type BrowserDeviceDraftLeaseCas = Readonly<{
	deviceRevision: number
	leaseRevision: number
}>

export type BrowserDeviceDraftWriteCas = Readonly<{
	deviceRevision: number
	draftRevision: number
	leaseRevision: number
}>

export type BrowserDeviceDraftReplaceCas = Readonly<{
	deviceRevision: number
	draftId: string
	draftRevision: number
	observedLeaseRevision: number | null
}>

export type BrowserWorkflowDraft = Readonly<{
	id: string
	kind: 'track-enrichment'
	draftRevision: number
	updatedAt: string
	payload: TrackEnrichmentDraft
}>

export type BrowserWorkflowDraftMetadata = Readonly<{
	id: string
	kind: BrowserWorkflowDraft['kind']
	draftRevision: number
	updatedAt: string
}>

export type BrowserWorkflowDraftReadState =
	| Readonly<{
			status: 'ready'
			metadata: BrowserWorkflowDraftMetadata
			draft: BrowserWorkflowDraft
	  }>
	| Readonly<{
			status: 'incompatible'
			metadata: BrowserWorkflowDraftMetadata
			schemaVersion: number
			reason: 'future-schema' | 'unsupported-schema'
	  }>
	| Readonly<{
			status: 'invalid'
			metadata: BrowserWorkflowDraftMetadata
	  }>

export type BrowserDraftLease = Readonly<{
	leaseRevision: number
	acquiredAt: string
	renewedAt: string
	expiresAt: string
}>

export type BrowserDraftLeaseState =
	| Readonly<{ status: 'unclaimed'; leaseRevision: number | null }>
	| Readonly<{
			status: 'live' | 'expired'
			lease: BrowserDraftLease
	  }>

export type BrowserWorkflowDraftEntry = Readonly<{
	draft: BrowserWorkflowDraftReadState
	lease: BrowserDraftLeaseState
}>

export type BrowserClaimedDraft = Readonly<{
	draft: BrowserWorkflowDraft
	lease: BrowserDraftLease
}>

export type BrowserClaimedDraftState = Readonly<{
	draft: BrowserWorkflowDraftReadState
	lease: BrowserDraftLease
}>

export type BrowserRepositoryEntityType =
	| 'workspace'
	| 'operations'
	| 'preferences'
	| 'records'
	| 'tracks'
	| 'crates'
	| 'saved-sets'
	| 'covers'
	| 'drafts'

export type BrowserRepositoryInvalidation = Readonly<{
	entity: BrowserRepositoryEntityType
	ids: readonly string[]
}>

export type BrowserRepositoryChange = Readonly<{
	protocolVersion: typeof BROWSER_LIBRARY_BROADCAST_PROTOCOL_VERSION
	eventId: string
	senderId: string
	type: 'commit' | 'delete' | 'reset'
	workspaceId: string | null
	repositoryId: string | null
	catalogRevision: number | null
	repositoryRevision: number | null
	contentRevision: number | null
	committedAt: string
	invalidations: readonly BrowserRepositoryInvalidation[]
}>

export type BrowserTransactionStep = Readonly<{
	command: string
	store: string
	operation: 'add' | 'delete' | 'put'
	ordinal: number
}>

export type BrowserBroadcastChannel = Pick<
	BroadcastChannel,
	'addEventListener' | 'close' | 'postMessage' | 'removeEventListener'
>

export type BrowserLibraryDependencies = {
	databaseName?: string
	indexedDB?: IDBFactory
	now?: () => Date
	randomUUID?: () => string
	createBroadcastChannel?: (name: string) => BrowserBroadcastChannel | null
	storageManager?: Pick<StorageManager, 'estimate'> | null
	onTransactionStep?: (step: BrowserTransactionStep) => void
	onBlockedUpgrade?: () => void
	onBlockingUpgrade?: () => void
	onUnexpectedClose?: () => void
}

export type BrowserStoredWorkflowDraft = Readonly<{
	envelopeVersion: typeof BROWSER_WORKFLOW_DRAFT_ENVELOPE_VERSION
	workspaceId: string
	repositoryId: string
	id: string
	kind: BrowserWorkflowDraft['kind']
	draftRevision: number
	updatedAt: string
	serializedPayload: string
}>

export type BrowserStoredDraftLease = Readonly<{
	workspaceId: string
	repositoryId: string
	draftId: string
	leaseRevision: number
}> &
	(
		| Readonly<{
				ownerToken: string
				acquiredAt: string
				renewedAt: string
				expiresAt: string
		  }>
		| Readonly<{
				ownerToken: null
				acquiredAt: null
				renewedAt: null
				expiresAt: null
		  }>
	)

export type BrowserStoredDeviceDraftRepository = Readonly<{
	workspaceId: string
	repositoryId: string
	deviceRevision: number
	createdAt: string
	updatedAt: string
}>

export type OpenBrowserDeviceDraftRepositoryOptions = {
	identity: BrowserWorkspaceIdentity
	dependencies?: BrowserLibraryDependencies
}

export interface BrowserDeviceDraftRepository {
	readonly identity: BrowserWorkspaceIdentity
	listDrafts(): Promise<
		BrowserDeviceDraftReadResult<readonly BrowserWorkflowDraftEntry[]>
	>
	readDraft(
		draftId: string
	): Promise<BrowserDeviceDraftReadResult<BrowserWorkflowDraftEntry | null>>
	createDraftAndClaim(
		draft: BrowserWorkflowDraft,
		ownerToken: string,
		expected: BrowserDeviceDraftCas
	): Promise<BrowserDeviceDraftReadResult<BrowserClaimedDraft>>
	claimDraft(
		draftId: string,
		ownerToken: string,
		expectedDeviceRevision: number
	): Promise<BrowserDeviceDraftReadResult<BrowserClaimedDraftState>>
	takeOverDraft(
		draftId: string,
		ownerToken: string,
		expected: BrowserDeviceDraftLeaseCas
	): Promise<BrowserDeviceDraftReadResult<BrowserClaimedDraftState>>
	renewDraftLease(
		draftId: string,
		ownerToken: string,
		expected: BrowserDeviceDraftLeaseCas
	): Promise<BrowserDeviceDraftReadResult<BrowserDraftLease>>
	releaseDraftLease(
		draftId: string,
		ownerToken: string,
		expected: BrowserDeviceDraftLeaseCas
	): Promise<BrowserDeviceDraftReadResult<void>>
	writeDraft(
		draft: BrowserWorkflowDraft,
		ownerToken: string,
		expected: BrowserDeviceDraftWriteCas
	): Promise<BrowserDeviceDraftReadResult<BrowserWorkflowDraft>>
	deleteDraft(
		draftId: string,
		ownerToken: string,
		expected: BrowserDeviceDraftWriteCas
	): Promise<BrowserDeviceDraftReadResult<void>>
	replaceDraftAndClaim(
		draft: BrowserWorkflowDraft,
		ownerToken: string,
		expected: BrowserDeviceDraftReplaceCas
	): Promise<BrowserDeviceDraftReadResult<BrowserClaimedDraft>>
	subscribe(
		listener: (change: BrowserRepositoryChange) => void,
		options?: { includeOwn?: boolean }
	): () => void
	close(): void
}
