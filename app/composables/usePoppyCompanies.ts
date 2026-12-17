import type { PoppyCompanyRow } from "#shared/types/poppy";

type PoppyCompanies = { added: PoppyCompanyRow[]; waiting: PoppyCompanyRow[] };

const COMPANIES_KEY = "poppy-companies";

export function usePoppyCompanies() {
  const forgetting = ref<string | null>(null);
  const { data, pending, error, refresh: refetch } = useFetch<PoppyCompanies>("/api/poppy/companies", {
    key: COMPANIES_KEY,
    server: false,
    ...payloadCacheOptions,
  });

  async function refresh() {
    clearCachedPayloadData(COMPANIES_KEY);
    await refetch();
  }

  async function forget(id: string) {
    forgetting.value = id;
    try {
      await $fetch(`/api/poppy/companies/${id}`, { method: "DELETE" });
      await refresh();
    }
    finally {
      forgetting.value = null;
    }
  }

  onMounted(() => {
    const onFocus = () => {
      void refresh();
    };
    window.addEventListener("focus", onFocus);
    onUnmounted(() => window.removeEventListener("focus", onFocus));
  });

  return { data, pending, error, refresh, forget, forgetting };
}
