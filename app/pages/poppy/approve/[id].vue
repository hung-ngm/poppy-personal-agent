<script setup lang="ts">
import type { ApprovalPageView, ApprovalResult } from "#shared/types/poppy";

const COUNTDOWN_TICK_MS = 1_000;

const route = useRoute();
const id = computed(() => String(route.params.id));

const { data: view, error, pending, refresh } = await useFetch<ApprovalPageView>(() => `/api/poppy/operations/${id.value}`);
if (error.value?.statusCode === 404) {
  throw createError({ statusCode: 404, statusMessage: "Not Found", fatal: true });
}
const { profile } = useProfile();

const acting = ref<"approve" | "decline" | "check" | null>(null);
const actionError = ref<string | null>(null);
const now = ref(Date.now());
let ticker: ReturnType<typeof setInterval> | undefined;

onMounted(() => {
  ticker = setInterval(() => {
    now.value = Date.now();
  }, COUNTDOWN_TICK_MS);
});
onBeforeUnmount(() => clearInterval(ticker));

const company = computed(() => view.value?.company.name ?? "");
useHead({ title: () => (company.value ? `Approve at ${company.value}` : "Approve") });

const expiresAtLabel = computed(() => {
  if (!view.value) return "";
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "medium",
    timeZone: profile.value?.timezone || undefined,
  }).format(new Date(view.value.expiresAt));
});

const msLeft = computed(() => (view.value ? new Date(view.value.expiresAt).getTime() - now.value : 0));
const countdown = computed(() => {
  const seconds = Math.max(0, Math.floor(msLeft.value / 1_000));
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, "0")}`;
});
const canApproveNow = computed(() => Boolean(view.value?.canApprove) && msLeft.value > 0);

const OUTCOME_TITLES = {
  performed: "Done",
  declined_by_user: "Declined",
  declined_by_company: "Declined",
  expired: "Expired",
  replaced: "Replaced by new terms",
  unknown: "Unknown outcome",
} as const;

const BLOCK_MESSAGES = {
  expired: "This request expired. Ask in your chat again.",
  sign_in_required: "Sign in to the Company again before you approve.",
  operations_not_offered: "The Company no longer offers Approvals.",
} as const;

function viewFromError(cause: unknown): ApprovalPageView | null {
  const data = (cause as { data?: { data?: { view?: ApprovalPageView | null } } }).data;
  return data?.data?.view ?? null;
}

async function act(kind: "approve" | "decline" | "check") {
  if (!view.value) return;
  acting.value = kind;
  actionError.value = null;
  try {
    const result = await $fetch<ApprovalResult>(`/api/poppy/operations/${view.value.id}/${kind}`, { method: "POST" });
    view.value = result.view;
  }
  catch (cause) {
    const latest = viewFromError(cause);
    if (latest) view.value = latest;
    else actionError.value = getFetchErrorMessage(cause);
  }
  finally {
    acting.value = null;
  }
}

async function reload() {
  await refresh();
}
</script>

<template>
  <UDashboardPanel
    id="poppy-approve"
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
          class="h-60 rounded-lg"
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
          <div class="flex flex-wrap items-center gap-2">
            <h1 class="text-lg font-medium text-highlighted">
              Approve at {{ view.company.name }}
            </h1>
            <UBadge
              color="neutral"
              variant="soft"
              class="font-mono"
            >
              {{ view.company.domain }}
            </UBadge>
          </div>

          <p class="text-sm text-toned">
            {{ view.account ? `Signed in as ${view.account.label}` : `Signed out at ${view.company.name}` }}
          </p>

          <UAlert
            v-if="view.unknownAtCompany.length > 0"
            color="warning"
            variant="subtle"
            title="Earlier requests with an unknown outcome"
          >
            <template #description>
              <p>Nobody knows yet whether {{ view.company.name }} did these:</p>
              <ul class="mt-1 list-disc pl-5">
                <li
                  v-for="other in view.unknownAtCompany"
                  :key="other.id"
                >
                  <NuxtLink
                    :to="`/poppy/approve/${other.id}`"
                    class="underline"
                  >
                    {{ other.summaryFirstLine ?? other.id }}
                  </NuxtLink>
                </li>
              </ul>
            </template>
          </UAlert>

          <div
            v-if="view.changes.length > 0"
            class="space-y-2 rounded-lg border border-warning/40 bg-warning/5 p-4"
          >
            <p class="text-sm font-medium text-highlighted">
              The terms changed
            </p>
            <ul class="space-y-1">
              <li
                v-for="change in view.changes"
                :key="change.path"
                class="text-sm text-toned"
              >
                {{ change.label }}: <span class="line-through">{{ change.before ?? "none" }}</span> → <span class="font-medium text-highlighted">{{ change.after ?? "removed" }}</span>
              </li>
            </ul>
          </div>

          <p
            v-if="view.summary"
            class="whitespace-pre-wrap text-sm text-highlighted"
          >
            {{ view.summary }}
          </p>

          <PoppyOperationTerms
            :terms-rows="view.termsRows"
            :money="view.money"
            :terms-json="view.termsJson"
          />

          <p class="text-sm text-toned">
            Expires at {{ expiresAtLabel }}
            <span
              v-if="view.state === 'awaiting_approval'"
              class="ml-1 tabular-nums text-muted"
            >({{ countdown }} left)</span>
          </p>

          <p class="text-sm text-toned">
            {{ view.undo === "company_says_reversible"
              ? `${view.company.name} says changes with this account can be undone. This is the Company's claim.`
              : `${view.company.name} did not say this can be undone. Treat it as permanent.` }}
          </p>

          <p class="font-mono text-[10px] text-dimmed">
            Revision {{ view.revision }}<template v-if="view.approval">
              · Reference {{ view.approval.reference }}
            </template>
          </p>

          <div class="space-y-3 rounded-lg border border-default p-5">
            <template v-if="view.state === 'awaiting_approval'">
              <p
                v-if="acting === 'approve'"
                class="inline-flex items-center gap-2 text-sm text-highlighted"
              >
                <UIcon
                  name="i-lucide-loader-circle"
                  class="size-4 animate-spin"
                />
                Sending to {{ view.company.name }}
              </p>
              <p
                v-else-if="view.blockedBecause || !canApproveNow"
                class="text-sm text-toned"
              >
                {{ BLOCK_MESSAGES[view.blockedBecause ?? "expired"] }}
              </p>
              <div class="flex flex-wrap items-center gap-2">
                <UButton
                  color="primary"
                  :disabled="!canApproveNow || acting !== null"
                  @click="act('approve')"
                >
                  Approve
                </UButton>
                <UButton
                  color="neutral"
                  variant="soft"
                  :loading="acting === 'decline'"
                  :disabled="acting !== null"
                  @click="act('decline')"
                >
                  Decline
                </UButton>
              </div>
            </template>

            <p
              v-else-if="view.state === 'approved'"
              class="inline-flex items-center gap-2 text-sm text-highlighted"
            >
              <UIcon
                name="i-lucide-loader-circle"
                class="size-4 animate-spin"
              />
              Sending to {{ view.company.name }}
              <UButton
                color="neutral"
                variant="link"
                size="xs"
                @click="reload"
              >
                Refresh
              </UButton>
            </p>

            <template v-else-if="view.outcome">
              <p class="text-sm font-medium text-highlighted">
                {{ OUTCOME_TITLES[view.outcome.kind] }}
              </p>
              <p
                v-if="view.outcome.kind === 'declined_by_company' && view.outcome.reason"
                class="whitespace-pre-wrap text-sm text-toned"
              >
                {{ view.company.name }} said: {{ view.outcome.reason }}
              </p>
              <p
                v-if="view.outcome.alternative"
                class="whitespace-pre-wrap text-sm text-toned"
              >
                {{ view.outcome.alternative }}
              </p>
              <p
                v-if="view.outcome.kind === 'unknown'"
                class="text-sm text-toned"
              >
                Nobody knows yet whether {{ view.company.name }} did this.
              </p>
              <NuxtLink
                v-if="view.replacedBy"
                :to="`/poppy/approve/${view.replacedBy}`"
                class="text-sm text-primary underline"
              >
                Review the new terms
              </NuxtLink>
              <UButton
                v-if="view.state === 'unknown' && view.checkAvailable"
                color="neutral"
                variant="soft"
                :loading="acting === 'check'"
                :disabled="acting !== null"
                @click="act('check')"
              >
                Check with {{ view.company.name }}
              </UButton>
            </template>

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
