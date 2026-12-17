<script setup lang="ts">
import type { PoppyAccountRow, PoppyCompanyRow } from "#shared/types/poppy";
import { agent } from "~~/shared/agent";

const { data, pending, error, refresh, forget, forgetting, signOut, signingOut } = usePoppyCompanies();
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
    const outcome = await forget(row.id);
    showForgetModal.value = false;
    if (outcome.signOutConfirmed) {
      toast.add({ title: `${row.domain} forgotten`, color: "success", icon: "i-lucide-check-circle" });
    }
    else {
      toast.add({
        title: `${row.domain} forgotten`,
        description: `${row.domain} did not confirm the sign-out. You can also remove ${agent.name} in your account settings at ${row.domain}.`,
        color: "warning",
        duration: 0,
      });
    }
  }
  catch (cause) {
    toast.add({ title: `Could not forget ${row.domain}`, description: getFetchErrorMessage(cause), color: "error" });
  }
}

const scopesOf = (account: PoppyAccountRow) => (account.scopes.length > 0 ? account.scopes.join(", ") : "No access");

function accountStatus(account: PoppyAccountRow, row: PoppyCompanyRow) {
  if (account.status === "signed_in") return "Signed in";
  if (account.signOutUnconfirmed) return `Sign-out not confirmed by ${row.domain}`;
  return account.signedOutBy === "company" ? `Signed out by ${row.domain}` : "Signed out";
}

async function signOutOf(account: PoppyAccountRow, row: PoppyCompanyRow) {
  try {
    const outcome = await signOut(account.id);
    if (outcome.confirmed) {
      toast.add({ title: `Signed out of ${account.name} at ${row.domain}`, color: "success", icon: "i-lucide-check-circle" });
    }
    else {
      toast.add({ title: `Signed out of ${account.name}`, description: `${row.domain} did not confirm the sign-out yet. Try again later.`, color: "warning" });
    }
  }
  catch (cause) {
    toast.add({ title: `Could not sign out of ${account.name}`, description: getFetchErrorMessage(cause), color: "error" });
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
                class="px-4 py-3"
              >
                <div class="flex items-center gap-3">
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
                <ul
                  v-if="row.accounts.length > 0"
                  class="mt-3 space-y-2 pl-11"
                >
                  <li
                    v-for="account in row.accounts"
                    :key="account.id"
                    class="flex items-center gap-3"
                  >
                    <div class="min-w-0 flex-1">
                      <p class="truncate text-sm text-highlighted">
                        {{ account.name }}
                      </p>
                      <p class="truncate text-xs text-muted">
                        {{ accountStatus(account, row) }} · {{ scopesOf(account) }}
                      </p>
                    </div>
                    <UButton
                      v-if="account.status === 'signed_in' || account.signOutUnconfirmed"
                      color="neutral"
                      variant="ghost"
                      size="xs"
                      :loading="signingOut === account.id"
                      @click="signOutOf(account, row)"
                    >
                      {{ account.status === 'signed_in' ? 'Sign out' : 'Try again' }}
                    </UButton>
                  </li>
                </ul>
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
            title="Operations"
            description="Everything your Companies asked you to approve, newest first."
          >
            <PoppyOperationsList />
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
