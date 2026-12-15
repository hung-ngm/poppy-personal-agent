<script setup lang="ts">
import type { PoppyAddView } from "#shared/types/poppy";
import { agent } from "~~/shared/agent";
import type { PoppyAddDecision } from "~/utils/poppy";

const route = useRoute();
const id = computed(() => String(route.params.id));

const { data: view, error, pending } = await useFetch<PoppyAddView>(() => `/api/poppy/add/${id.value}`);

const deciding = ref<PoppyAddDecision | null>(null);
const decided = ref(false);
const decisionError = ref<string | null>(null);

const status = computed(() => view.value?.status);
const domain = computed(() => view.value?.domain ?? "");

useHead({ title: () => (domain.value ? `Add ${domain.value}` : "Add a Company") });

async function decide(decision: PoppyAddDecision) {
  if (!view.value) return;
  deciding.value = decision;
  decisionError.value = null;
  try {
    const outcome = await decidePoppyAdd(view.value.id, decision);
    view.value = { ...view.value, status: outcome };
    decided.value = true;
  }
  catch (cause) {
    decisionError.value = getFetchErrorMessage(cause);
  }
  finally {
    deciding.value = null;
  }
}
</script>

<template>
  <UDashboardPanel
    id="poppy-add"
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
            Let {{ agent.name }} contact {{ domain }}?
          </h1>

          <div class="space-y-4 rounded-lg border border-default p-5">
            <p class="break-all font-mono text-2xl text-highlighted">
              {{ domain }}
            </p>

            <UAlert
              v-if="view.requestedDomain !== view.domain"
              color="warning"
              variant="subtle"
              :description="`You asked for ${view.requestedDomain}. The Company at that address is ${view.domain}.`"
            />

            <UAlert
              v-if="view.nonAscii"
              color="warning"
              variant="subtle"
              description="This domain uses letters from another alphabet. Check it letter by letter."
            />

            <p
              v-if="view.name"
              class="text-sm text-toned"
            >
              It calls itself {{ view.name }}. Nothing has confirmed this name.
            </p>

            <p class="text-sm text-muted">
              Adding lets {{ agent.name }} talk to {{ domain }} for you. You can forget it at any time in Settings.
            </p>

            <div
              v-if="status === 'added'"
              class="flex flex-wrap items-center gap-3"
            >
              <span class="inline-flex items-center gap-1.5 text-sm text-highlighted">
                <UIcon
                  name="i-lucide-check-circle"
                  class="size-4 text-success"
                />
                {{ domain }} is added.
              </span>
              <UButton
                color="neutral"
                variant="ghost"
                size="sm"
                to="/settings/companies"
              >
                See your Companies
              </UButton>
            </div>

            <div
              v-else
              class="flex flex-wrap items-center gap-2"
            >
              <UButton
                color="primary"
                :loading="deciding === 'added'"
                :disabled="deciding !== null"
                @click="decide('added')"
              >
                {{ status === "declined" ? "Add anyway" : `Add ${domain}` }}
              </UButton>
              <UButton
                v-if="status === 'proposed'"
                color="neutral"
                variant="soft"
                :loading="deciding === 'declined'"
                :disabled="deciding !== null"
                @click="decide('declined')"
              >
                Decline
              </UButton>
              <span
                v-if="status === 'declined'"
                class="text-sm text-muted"
              >You declined {{ domain }}.</span>
            </div>

            <p
              v-if="decisionError"
              class="text-sm text-error"
            >
              {{ decisionError }}
            </p>
          </div>

          <p
            v-if="decided"
            class="text-sm text-muted"
          >
            You can go back to your chat.
          </p>
        </div>
      </div>
    </template>
  </UDashboardPanel>
</template>
