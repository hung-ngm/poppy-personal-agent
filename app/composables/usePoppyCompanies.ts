import type { PoppyCompanyRow } from "#shared/types/poppy";

type PoppyCompanies = { added: PoppyCompanyRow[]; waiting: PoppyCompanyRow[] };

export function usePoppyCompanies() {
  const forgetting = ref<string | null>(null);
  const { data, pending, error, refresh } = useFetch<PoppyCompanies>("/api/poppy/companies", {
    server: false,
    ...payloadCacheOptions,
  });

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
