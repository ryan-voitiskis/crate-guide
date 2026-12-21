<script setup lang="ts">
import { Search } from '@lucide/vue'

const recordsStore = useWorkbenchRecordsStore()

function handleSearch(value: string | number) {
	recordsStore.performSearch(String(value))
}
</script>

<template>
	<div class="relative flex w-full max-w-md items-center">
		<Search
			class="text-muted-foreground absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2"
		/>
		<Input
			data-records-search-input
			:model-value="recordsStore.searchQuery"
			name="search"
			placeholder="Search"
			class="bg-background pr-12 pl-10"
			@update:model-value="handleSearch"
		/>
		<div class="absolute top-1/2 right-3 hidden -translate-y-1/2 md:block">
			<div
				class="bg-muted text-muted-foreground flex h-6 w-6 items-center justify-center rounded border text-xs font-medium"
			>
				/
			</div>
		</div>
	</div>
</template>
