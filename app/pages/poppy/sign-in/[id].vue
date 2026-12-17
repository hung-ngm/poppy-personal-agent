<script setup lang="ts">
import type { PoppySignInPage, PoppySignInStartAnswer } from "#shared/types/poppy";
import { agent } from "~~/shared/agent";

const EXCHANGE_POLL_MS = 1_000;
const EXCHANGE_POLL_LIMIT = 30;
const DECLINED_CODES = new Set(["access_denied", "cancelled"]);

const route = useRoute();
const id = computed(() => String(route.params.id));

const { data: view, error, pending, refresh } = await useFetch<PoppySignInPage>(() => `/api/poppy/sign-ins/${id.value}`);

const label = ref("");
const acting = ref<"continue" | "cancel" | null>(null);
const actionError = ref<string | null>(null);
const polls = ref(0);
let pollTimer: ReturnType<typeof setTimeout> | undefined;

const company = computed(() => view.value?.companyName ?? view.value?.domain ?? "");
const status = computed(() => view.value?.status);

useHead({ title: () => (company.value ? `Sign in to ${company.value}` : "Sign in") });

function pollWhileExchanging() {
  clearTimeout(pollTimer);
  if (status.value !== "exchanging" || polls.value >= EXCHANGE_POLL_LIMIT) return;
  pollTimer = setTimeout(async () => {
    polls.value++;
    await refresh();
    pollWhileExchanging();
  }, EXCHANGE_POLL_MS);
}

onMounted(pollWhileExchanging);
onBeforeUnmount(() => clearTimeout(pollTimer));

async function continueToCompany() {
  if (!view.value) return;
  acting.value = "continue";
  actionError.value = null;
  try {
    const answer = await $fetch<PoppySignInStartAnswer>(`/api/poppy/sign-ins/${view.value.id}/start`, {
      method: "POST",
      body: { label: label.value.trim() || null },
    });
    if ("authorizationUrl" in answer) {
      window.location.assign(answer.authorizationUrl);
      return;
    }
    await refresh();
    pollWhileExchanging();
  }
  catch (cause) {
    actionError.value = `${getFetchErrorMessage(cause)} Try again.`;
  }
  finally {
    acting.value = null;
  }
}

async function cancel() {
  if (!view.value) return;
  acting.value = "cancel";
  actionError.value = null;
  try {
    view.value = await $fetch<PoppySignInPage>(`/api/poppy/sign-ins/${view.value.id}/cancel`, { method: "POST" });
  }
  catch (cause) {
    actionError.value = getFetchErrorMessage(cause);
  }
  finally {
    acting.value = null;
  }
}
</script>

<template>
  <UDashboardPanel
    id="poppy-sign-in"
    class="min-h-0"
    :ui="{ body: 'p-0 sm:p-0' }"
  >
    <template #header>
      <AppNavbar />
    </template>

    <template #body>
      <div class="mx-auto w-full max-w-2xl px-6 py-8">
        <USkeleton
          v-if="pending && !view"
          class="h-40 rounded-lg"
        />

        <UAlert
          v-else-if="error || !view"
          color="error"
          variant="subtle"
          title="This page is not available"
          description="It may belong to another account, or the Company was forgotten."
        />

        <div
          v-else
          class="space-y-5"
        >
          <h1 class="text-lg font-medium text-highlighted">
            Sign in to {{ company }}
          </h1>

          <div class="space-y-4 rounded-lg border border-default p-5">
            <template v-if="status === 'pending'">
              <p class="text-sm text-toned">
                You sign in on {{ company }}'s own page. {{ agent.name }} never sees your password.
              </p>

              <div class="space-y-1">
                <p class="text-sm text-muted">
                  Access asked for
                </p>
                <ul class="flex flex-wrap gap-2">
                  <li
                    v-for="scope in view.scopes"
                    :key="scope"
                  >
                    <UBadge
                      color="neutral"
                      variant="soft"
                      class="font-mono"
                    >
                      {{ scope }}
                    </UBadge>
                  </li>
                </ul>
              </div>

              <p
                v-if="view.existingAccount"
                class="text-sm text-toned"
              >
                Sign in with the same {{ company }} account you used before{{ view.accountLabel ? ` (${view.accountLabel})` : "" }}.
              </p>

              <UFormField
                v-else
                label="Name this account"
                hint="Optional"
              >
                <UInput
                  v-model="label"
                  :maxlength="40"
                  placeholder="Personal, Business…"
                  class="w-full"
                />
              </UFormField>

              <div class="flex flex-wrap items-center gap-2">
                <UButton
                  color="primary"
                  :loading="acting === 'continue'"
                  :disabled="acting !== null"
                  @click="continueToCompany"
                >
                  Continue to {{ company }}
                </UButton>
                <UButton
                  color="neutral"
                  variant="soft"
                  :loading="acting === 'cancel'"
                  :disabled="acting !== null"
                  @click="cancel"
                >
                  Cancel
                </UButton>
              </div>
            </template>

            <p
              v-else-if="status === 'exchanging'"
              class="inline-flex items-center gap-2 text-sm text-highlighted"
            >
              <UIcon
                name="i-lucide-loader-circle"
                class="size-4 animate-spin"
              />
              Finishing sign-in
            </p>

            <p
              v-else-if="status === 'completed'"
              class="inline-flex items-center gap-1.5 text-sm text-highlighted"
            >
              <UIcon
                name="i-lucide-check-circle"
                class="size-4 text-success"
              />
              Signed in to {{ company }}. You can return to your chat.
            </p>

            <p
              v-else-if="status === 'denied'"
              class="text-sm text-toned"
            >
              {{ DECLINED_CODES.has(view.errorCode ?? "")
                ? `You declined. ${agent.name} will not use your ${company} account.`
                : `${company} did not finish the sign-in.` }}
            </p>

            <p
              v-else
              class="text-sm text-toned"
            >
              This sign-in link has expired. Ask in your chat again.
            </p>

            <p
              v-if="actionError"
              class="text-sm text-error"
            >
              {{ actionError }}
            </p>
          </div>
        </div>
      </div>
    </template>
  </UDashboardPanel>
</template>
