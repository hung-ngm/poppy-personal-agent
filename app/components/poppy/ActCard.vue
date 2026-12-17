<script setup lang="ts">
import type { PoppyAddView } from "#shared/types/poppy";
import type { AuthorizationChallengeState } from "~/composables/chat/useAuthorizationChallenges";
import type { PoppyAddDecision } from "~/utils/poppy";

const props = defineProps<{
  challenge: AuthorizationChallengeState;
}>();

const target = computed(() => poppyActFromUrl(props.challenge.url));
const isAdd = computed(() => target.value?.act === "add");

const view = ref<PoppyAddView | null>(null);
const loadError = ref<string | null>(null);
const deciding = ref<PoppyAddDecision | null>(null);
const decisionError = ref<string | null>(null);

async function load() {
  if (!isAdd.value || !target.value) return;
  try {
    view.value = await $fetch<PoppyAddView>(`/api/poppy/add/${target.value.id}`);
  }
  catch (cause) {
    loadError.value = getFetchErrorMessage(cause);
  }
}

onMounted(load);

async function decide(decision: PoppyAddDecision) {
  if (!view.value) return;
  deciding.value = decision;
  decisionError.value = null;
  try {
    view.value = { ...view.value, status: await decidePoppyAdd(view.value.id, decision) };
  }
  catch (cause) {
    decisionError.value = getFetchErrorMessage(cause);
  }
  finally {
    deciding.value = null;
  }
}

function openPage() {
  if (props.challenge.url) window.open(props.challenge.url, "_blank", "noopener,noreferrer");
}
</script>

<template>
  <div class="rounded-lg border border-default/70 bg-elevated/30 px-3.5 py-3">
    <div class="flex items-start gap-3">
      <div class="flex size-8 shrink-0 items-center justify-center rounded-md border border-default/60 bg-default/50">
        <UIcon
          name="i-lucide-building-2"
          class="size-4 text-toned"
        />
      </div>

      <div
        v-if="isAdd"
        class="min-w-0 flex-1 space-y-2"
      >
        <USkeleton
          v-if="!view && !loadError"
          class="h-10 rounded-md"
        />
        <p
          v-else-if="loadError"
          class="text-sm text-error"
        >
          {{ loadError }}
        </p>
        <template v-else-if="view">
          <p class="break-all font-mono text-sm text-highlighted">
            {{ view.domain }}
          </p>
          <p
            v-if="view.name"
            class="text-xs text-muted"
          >
            It calls itself {{ view.name }}. Nothing has confirmed this name.
          </p>
          <p
            v-if="view.status === 'added'"
            class="text-xs text-toned"
          >
            {{ view.domain }} is added.
          </p>
          <p
            v-else-if="view.status === 'declined'"
            class="text-xs text-toned"
          >
            You declined {{ view.domain }}.
          </p>
          <div
            v-if="view.status === 'proposed'"
            class="flex flex-wrap gap-2"
          >
            <UButton
              size="xs"
              :loading="deciding === 'added'"
              :disabled="deciding !== null"
              @click="decide('added')"
            >
              Add {{ view.domain }}
            </UButton>
            <UButton
              size="xs"
              color="neutral"
              variant="soft"
              :loading="deciding === 'declined'"
              :disabled="deciding !== null"
              @click="decide('declined')"
            >
              Decline
            </UButton>
          </div>
          <p
            v-if="decisionError"
            class="text-xs text-error"
          >
            {{ decisionError }}
          </p>
        </template>
      </div>

      <div
        v-else
        class="flex min-w-0 flex-1 items-center justify-between gap-3"
      >
        <p class="text-sm text-highlighted">
          {{ challenge.displayName ?? "Poppy" }}
        </p>
        <UButton
          size="xs"
          color="neutral"
          variant="soft"
          trailing-icon="i-lucide-arrow-up-right"
          @click="openPage"
        >
          Open page
        </UButton>
      </div>
    </div>
  </div>
</template>
