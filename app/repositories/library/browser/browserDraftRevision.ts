import { decodeBrowserDeviceDraftRepository } from './browserLibraryCodecs'
import {
	BrowserRepositoryConflictError,
	BrowserStorageCodecError
} from './browserLibraryErrors'
import type { BrowserTransactionWriter } from './browserLibraryRuntime'
import { BROWSER_LIBRARY_STORES, requestResult } from './browserLibrarySchema'
import type {
	BrowserStoredDeviceDraftRepository,
	BrowserWorkspaceIdentity
} from './browserLibraryTypes'

// Drafts, leases and their shared device revision must change atomically.
export const BROWSER_DRAFT_STORES = [
	BROWSER_LIBRARY_STORES.deviceDraftRepositories,
	BROWSER_LIBRARY_STORES.drafts,
	BROWSER_LIBRARY_STORES.draftLeases
] as const

export async function readBrowserDraftRevisionState(
	transaction: IDBTransaction,
	identity: BrowserWorkspaceIdentity,
	allowMissingDeviceState: boolean
): Promise<BrowserStoredDeviceDraftRepository | null> {
	const stored = await requestResult(
		transaction
			.objectStore(BROWSER_LIBRARY_STORES.deviceDraftRepositories)
			.get([identity.workspaceId, identity.repositoryId])
	)
	if (stored === undefined) {
		if (allowMissingDeviceState) return null
		throw new BrowserStorageCodecError('/deviceDraftRepository')
	}
	return decodeBrowserDeviceDraftRepository(stored, identity)
}

export function assertBrowserDraftRevision(
	state: BrowserStoredDeviceDraftRepository | null,
	expected: number
) {
	const actual = state?.deviceRevision ?? 0
	if (actual !== expected) {
		throw new BrowserRepositoryConflictError(
			'device-revision',
			expected,
			actual
		)
	}
}

export function writeNextBrowserDraftRevision(
	transaction: IDBTransaction,
	writer: BrowserTransactionWriter,
	identity: BrowserWorkspaceIdentity,
	state: BrowserStoredDeviceDraftRepository | null,
	updatedAt: string
): number {
	const device = decodeBrowserDeviceDraftRepository(
		{
			workspaceId: identity.workspaceId,
			repositoryId: identity.repositoryId,
			deviceRevision: (state?.deviceRevision ?? 0) + 1,
			createdAt: state?.createdAt ?? updatedAt,
			updatedAt
		},
		identity
	)
	writer.put(
		transaction.objectStore(BROWSER_LIBRARY_STORES.deviceDraftRepositories),
		device
	)
	return device.deviceRevision
}
