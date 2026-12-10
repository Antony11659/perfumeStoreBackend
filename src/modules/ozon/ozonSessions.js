import { randomUUID } from "node:crypto";
import { supabase } from "../../lib/supabase.js";

const productionDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Moscow", year: "numeric", month: "2-digit", day: "2-digit",
});
const retryableDatabaseCodes = new Set(["40001", "40P01", "55P03", "57014"]);

export const beginOzonSessionWrite = async () => {
  const parts = Object.fromEntries(productionDate.formatToParts(new Date()).map(({ type, value }) => [type, value]));
  const sessionDate = `${parts.year}-${parts.month}-${parts.day}`;
  const { data, error } = await supabase.from("production_sessions")
    .select("last_write_id")
    .eq("source", "ozon_fbs")
    .eq("session_date", sessionDate)
    .maybeSingle()
    .abortSignal(AbortSignal.timeout(10000));

  if (error) throw new Error("Failed to load the current Ozon session version", { cause: error });

  return {
    p_write_id: randomUUID(),
    p_session_date: sessionDate,
    p_expected_write_id: data?.last_write_id ?? null,
  };
};

export const saveOzonSession = async (write, session, productsBySku) => {
  const args = {
    ...write,
    p_raw_shops: session.shops,
    p_perfume_by_sku: Object.fromEntries(
      Array.from(productsBySku, ([sku, product]) => [sku, {
        perfumeId: product.perfumeId,
        name: product.name ?? null,
        volumeMl: product.volume,
      }]),
    ),
  };

  // A retry must reuse the prepared snapshot and version even if the first
  // request committed and its response was lost.
  for (let attempt = 0; attempt < 2; attempt++) {
    let result;
    try {
      result = await supabase.rpc("save_ozon_production_session_v1", args)
        .abortSignal(AbortSignal.timeout(10000));
    } catch (error) {
      if (attempt === 0 && (error instanceof TypeError ||
          ["AbortError", "TimeoutError"].includes(error?.name))) continue;
      throw new Error("Failed to save Ozon session", { cause: error });
    }

    const { data, error, status } = result;
    if (error) {
      if (attempt === 0 && (status === 0 || status === 408 || status >= 500 ||
          retryableDatabaseCodes.has(error.code))) continue;
      throw new Error("Failed to save Ozon session", { cause: error });
    }

    if (data?.status === "stale") return null;
    if ((data?.status === "saved" || data?.status === "replayed") &&
        data.session?.id === 1 && typeof data.session.updated_at === "string" &&
        Array.isArray(data.session.shops)) return data.session;
    throw new Error("Unexpected Ozon session save response");
  }
};

export const getOzonSession = async () => {
  const { data, error } = await supabase
    .from("ozon_session")
    .select("*")
    .eq("id", 1)
    .single();

  if (error) {
    let supabaseHostname = null;
    let supabaseHttps = false;

    try {
      const url = new URL(process.env.SUPABASE_URL);
      supabaseHostname = url.hostname;
      supabaseHttps = url.protocol === "https:";
    } catch {
      // Keep diagnostics from replacing the original Supabase error.
    }

    console.error("getOzonSession Supabase diagnostic", JSON.stringify({
      message: error.message,
      details: error.details,
      hint: error.hint,
      code: error.code,
      supabaseUrlExists: Boolean(process.env.SUPABASE_URL),
      supabaseHostname,
      supabaseHttps,
    }));

    throw new Error(
      `Failed to get Ozon session: ${error.message}`,
      { cause: error }
    );
  }

  return data;

};
