<script setup lang="ts">
import type { MoneyRow, TermsRow } from "#shared/types/poppy";

defineProps<{
  termsRows: TermsRow[];
  money: MoneyRow[];
  termsJson: string;
}>();
</script>

<template>
  <div class="space-y-4">
    <ul
      v-if="money.length > 0"
      class="space-y-1"
    >
      <li
        v-for="row in money"
        :key="row.path"
        class="flex items-baseline justify-between gap-4"
      >
        <span class="text-sm text-toned">{{ row.label }}</span>
        <span class="font-medium tabular-nums text-highlighted">{{ row.amount }} {{ row.currency }}</span>
      </li>
    </ul>

    <dl class="divide-y divide-default rounded-lg border border-default">
      <div
        v-for="row in termsRows"
        :key="row.path"
        class="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-3 py-2"
      >
        <dt class="text-sm text-toned">
          {{ row.label }}
          <span class="ml-1 font-mono text-[10px] text-dimmed">{{ row.path }}</span>
        </dt>
        <dd class="whitespace-pre-wrap break-all text-sm text-highlighted">
          {{ row.value }}
        </dd>
      </div>
    </dl>

    <UCollapsible>
      <UButton
        color="neutral"
        variant="link"
        size="xs"
        trailing-icon="i-lucide-chevron-down"
        class="px-0"
      >
        Terms as the Company sent them
      </UButton>
      <template #content>
        <pre class="mt-2 max-h-80 overflow-auto rounded-md bg-elevated p-3 text-xs">{{ termsJson }}</pre>
      </template>
    </UCollapsible>
  </div>
</template>
