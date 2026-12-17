<script setup lang="ts">
import type { ApprovalResult, OperationListItem, OperationState } from "#shared/types/poppy";

const STATE_BADGES: Record<OperationState, { label: string; color: "warning" | "info" | "success" | "neutral" | "error" }> = {
  awaiting_approval: { label: "Waiting for you", color: "warning" },
  approved: { label: "Sending", color: "info" },
  performed: { label: "Done", color: "success" },
  declined: { label: "Declined", color: "neutral" },
  expired: { label: "Expired", color: "neutral" },
  unknown: { label: "Unknown outcome", color: "error" },
};

const { data, pending, error, refresh } = await useFetch<OperationListItem[]>("/api/poppy/operations");
const toast = useToast();
const checking = ref<string | null>(null);

const operations = computed(() => data.value ?? []);

const when = (item: OperationListItem) =>
  new Date(item.updatedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

function describe(item: OperationListItem) {
  const parts = [item.company.name, when(item)];
  if (item.account) parts.push(item.account.label);
  return parts.join(" · ");
}

async function check(item: OperationListItem) {
  checking.value = item.id;
  try {
    const result = await $fetch<ApprovalResult>(`/api/poppy/operations/${item.id}/check`, { method: "POST" });
    if (!result.settled) toast.add({ title: `${item.company.name} has not answered yet`, color: "warning" });
    await refresh();
  }
  catch (cause) {
    toast.add({ title: `Could not check with ${item.company.name}`, description: getFetchErrorMessage(cause), color: "error" });
  }
  finally {
    checking.value = null;
  }
}

</script>

<template>
  <div
    v-if="pending && !data"
    class="px-4 py-3"
  >
    <USkeleton class="h-12 rounded-md" />
  </div>

  <div
    v-else-if="error"
    class="px-4 py-3"
  >
    <UAlert
      color="error"
      variant="subtle"
      title="Failed to load Operations"
      :description="getFetchErrorMessage(error)"
    />
  </div>

  <p
    v-else-if="operations.length === 0"
    class="px-4 py-3 text-sm text-muted"
  >
    No Operations yet.
  </p>

  <template v-else>
    <SettingsRow
      v-for="item in operations"
      :key="item.id"
      :label="item.summaryFirstLine ?? `Request at ${item.company.name}`"
      :description="describe(item)"
      inline
    >
      <template #control>
        <div class="flex shrink-0 items-center gap-2">
          <UBadge
            :color="STATE_BADGES[item.state].color"
            variant="subtle"
          >
            {{ STATE_BADGES[item.state].label }}
          </UBadge>
          <UButton
            v-if="item.state === 'unknown' && item.checkAvailable"
            color="neutral"
            variant="soft"
            size="xs"
            :loading="checking === item.id"
            :disabled="checking !== null"
            @click="check(item)"
          >
            Check with {{ item.company.name }}
          </UButton>
          <UButton
            color="neutral"
            :variant="item.state === 'awaiting_approval' ? 'soft' : 'ghost'"
            size="xs"
            :to="`/poppy/approve/${item.id}`"
          >
            {{ item.state === 'awaiting_approval' ? 'Review' : 'Open' }}
          </UButton>
        </div>
      </template>
    </SettingsRow>
  </template>
</template>
