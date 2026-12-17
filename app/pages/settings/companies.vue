<script setup lang="ts">
import type { PoppyCompanyRow } from "#shared/types/poppy";
import { agent } from "~~/shared/agent";

const { data, pending, error, refresh, forget, forgetting } = usePoppyCompanies();
const toast = useToast();

const confirming = ref<PoppyCompanyRow | null>(null);
const showForgetModal = ref(false);

function askToForget(row: PoppyCompanyRow) {
  confirming.value = row;
  showForgetModal.value = true;
}

const isInitialLoad = computed(() => !data.value && !error.value);
const added = computed(() => data.value?.added ?? []);
const waiting = computed(() => data.value?.waiting ?? []);

const addedOn = (row: PoppyCompanyRow) =>
  row.addedAt ? `Added ${new Date(row.addedAt).toLocaleDateString(undefined, { dateStyle: "medium" })}` : "";

async function confirmForget() {
  const row = confirming.value;
  if (!row) return;
  try {
    await forget(row.id);
    showForgetModal.value = false;
    toast.add({ title: `${row.domain} forgotten`, color: "success", icon: "i-lucide-check-circle" });
  }
  catch (cause) {
    toast.add({ title: `Could not forget ${row.domain}`, description: getFetchErrorMessage(cause), color: "error" });
  }
}
</script>

<template>
  <UDashboardPanel
    id="settings-companies"
    class="min-h-0"
    :ui="{ body: 'p-0 sm:p-0' }"
  >
    <template #header>
      <AppNavbar />
    </template>

    <template #body>
      <div class="mx-auto w-full max-w-2xl px-6 py-8">
        <header class="mb-8">
          <h1 class="mb-1 text-lg font-medium text-highlighted">
            Settings
          </h1>
          <p class="max-w-lg text-sm text-muted">
            Manage your identity, memory, and integrations.
          </p>
        </header>

        <SettingsNav class="mb-8" />

        <div class="space-y-8">
          <SettingsSection
            title="Companies"
            :description="`Businesses ${agent.name} can deal with for you over Poppy. Only you can add one.`"
          >
            <div
              v-if="isInitialLoad"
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
                title="Failed to load Companies"
                :description="getFetchErrorMessage(error)"
              />
            </div>

            <p
              v-else-if="added.length === 0"
              class="px-4 py-3 text-sm text-muted"
            >
              No Companies yet. Ask {{ agent.name }} to add one.
            </p>

            <template v-else>
              <div
                v-for="row in added"
                :key="row.id"
                class="flex items-center gap-3 px-4 py-3"
              >
                <div class="flex size-8 shrink-0 items-center justify-center rounded-md border border-default bg-elevated">
                  <UIcon
                    name="i-lucide-building-2"
                    class="size-4 text-toned"
                  />
                </div>
                <div class="min-w-0 flex-1">
                  <h2 class="truncate font-mono text-sm text-highlighted">
                    {{ row.domain }}
                  </h2>
                  <p class="truncate text-xs text-muted">
                    <span v-if="row.name">Calls itself {{ row.name }}</span>
                    <span
                      v-if="row.name && row.addedAt"
                      class="text-dimmed"
                    > · </span>
                    {{ addedOn(row) }}
                  </p>
                </div>
                <UButton
                  color="neutral"
                  variant="ghost"
                  size="xs"
                  :loading="forgetting === row.id"
                  @click="askToForget(row)"
                >
                  Forget
                </UButton>
              </div>
            </template>

            <template #actions>
              <UButton
                color="neutral"
                variant="ghost"
                size="xs"
                icon="i-lucide-refresh-cw"
                :loading="pending && !isInitialLoad"
                aria-label="Refresh Companies"
                @click="refresh()"
              />
            </template>
          </SettingsSection>

          <SettingsSection
            v-if="waiting.length > 0"
            title="Waiting for you"
          >
            <div
              v-for="row in waiting"
              :key="row.id"
              class="flex items-center gap-3 px-4 py-3"
            >
              <div class="min-w-0 flex-1">
                <h2 class="truncate font-mono text-sm text-highlighted">
                  {{ row.domain }}
                </h2>
                <p
                  v-if="row.name"
                  class="truncate text-xs text-muted"
                >
                  Calls itself {{ row.name }}
                </p>
              </div>
              <UButton
                color="neutral"
                variant="soft"
                size="xs"
                :to="`/poppy/add/${row.id}`"
              >
                Review
              </UButton>
            </div>
          </SettingsSection>
        </div>
      </div>

      <UModal
        v-model:open="showForgetModal"
        :title="`Forget ${confirming?.domain}?`"
        :description="`${agent.name} will delete everything it holds for you at ${confirming?.domain}. If you add it again, ${confirming?.domain} will see you as a new person.`"
      >
        <template #footer>
          <UButton
            color="neutral"
            variant="ghost"
            @click="() => { showForgetModal = false }"
          >
            Cancel
          </UButton>
          <UButton
            color="error"
            size="sm"
            :loading="forgetting !== null"
            @click="confirmForget"
          >
            Forget
          </UButton>
        </template>
      </UModal>
    </template>
  </UDashboardPanel>
</template>
