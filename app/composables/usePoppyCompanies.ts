import type { PoppyCompanyRow } from "#shared/types/poppy";

type PoppyCompanies = { added: PoppyCompanyRow[]; waiting: PoppyCompanyRow[] };

const COMPANIES_KEY = "poppy-companies";

export function usePoppyCompanies() {
  const forgetting = ref<string | null>(null);
  const signingOut = ref<string | null>(null);
  const { data, pending, error, refresh: refetch } = useFetch<PoppyCompanies>("/api/poppy/companies", {
    key: COMPANIES_KEY,
    server: false,
    ...payloadCacheOptions,
  });

  async function refresh() {
    clearCachedPayloadData(COMPANIES_KEY);
    await refetch();
  }

  async function forget(id: string): Promise<{ signOutConfirmed: boolean }> {
    forgetting.value = id;
    try {
      const outcome = await $fetch<{ signOutConfirmed: boolean }>(`/api/poppy/companies/${id}`, { method: "DELETE" });
      await refresh();
      return outcome;
    }
    finally {
      forgetting.value = null;
    }
  }

  async function signOut(accountId: string): Promise<{ confirmed: boolean }> {
    signingOut.value = accountId;
    try {
      const outcome = await $fetch<{ confirmed: boolean }>(`/api/poppy/accounts/${accountId}/sign-out`, { method: "POST" });
      await refresh();
      return outcome;
    }
    finally {
      signingOut.value = null;
    }
  }

  onMounted(() => {
    const onFocus = () => {
      void refresh();
    };
    window.addEventListener("focus", onFocus);
    onUnmounted(() => window.removeEventListener("focus", onFocus));
  });

  return { data, pending, error, refresh, forget, forgetting, signOut, signingOut };
}
