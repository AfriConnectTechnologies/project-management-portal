export type ForeignCurrency = "USD" | "EUR";
export type EtbRateSource = "live" | "configured";
export type EtbRate = { rate: number; source: EtbRateSource };

const LIVE_RATES_URL = "https://api.exchangerate-api.com/v4/latest/ETB";
const LIVE_TIMEOUT_MS = 3000;
const LIVE_CACHE_TTL_MS = 60 * 60 * 1000;
// The on-prem server may have no internet; don't wait on the timeout for every request.
const LIVE_FAILURE_TTL_MS = 5 * 60 * 1000;

const CONFIGURED_RATE_ENV: Record<ForeignCurrency, string> = {
  USD: "EXCHANGE_RATE_USD_ETB",
  EUR: "EXCHANGE_RATE_EUR_ETB",
};

type LiveCache = { etbPerUnit: Partial<Record<ForeignCurrency, number>>; fetchedAt: number };

let liveCache: LiveCache | null = null;
let liveFailedAt: number | null = null;
let inFlight: Promise<LiveCache | null> | null = null;

function positiveNumber(value: unknown): number | null {
  const numeric = typeof value === "string" ? Number(value.trim()) : value;
  return typeof numeric === "number" && Number.isFinite(numeric) && numeric > 0 ? numeric : null;
}

async function fetchLiveRates(): Promise<LiveCache | null> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), LIVE_TIMEOUT_MS);
  try {
    const res = await fetch(LIVE_RATES_URL, { signal: controller.signal, cache: "no-store" });
    if (!res.ok) throw new Error(`Exchange rate API returned ${res.status}`);
    const data = await res.json();

    const etbPerUnit: Partial<Record<ForeignCurrency, number>> = {};
    for (const currency of ["USD", "EUR"] as const) {
      const unitsPerEtb = positiveNumber(data?.rates?.[currency]);
      if (unitsPerEtb) etbPerUnit[currency] = 1 / unitsPerEtb;
    }
    if (Object.keys(etbPerUnit).length === 0) throw new Error("Exchange rate API returned no usable rates");

    return { etbPerUnit, fetchedAt: Date.now() };
  } catch (error) {
    console.error("Live exchange rates unavailable:", error instanceof Error ? error.message : error);
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
}

async function getLiveRates(): Promise<LiveCache | null> {
  const now = Date.now();
  if (liveCache && now - liveCache.fetchedAt < LIVE_CACHE_TTL_MS) return liveCache;
  if (liveFailedAt && now - liveFailedAt < LIVE_FAILURE_TTL_MS) return null;

  inFlight ??= fetchLiveRates().finally(() => {
    inFlight = null;
  });
  const result = await inFlight;
  if (result) {
    liveCache = result;
    liveFailedAt = null;
  } else {
    liveFailedAt = Date.now();
  }
  return result;
}

/** ETB per 1 unit of `currency`: live rate first, then the admin-configured env rate, otherwise null. */
export async function getEtbRate(currency: ForeignCurrency): Promise<EtbRate | null> {
  const live = await getLiveRates();
  const liveRate = live?.etbPerUnit[currency];
  if (liveRate) return { rate: liveRate, source: "live" };

  const configured = positiveNumber(process.env[CONFIGURED_RATE_ENV[currency]]);
  if (configured) return { rate: configured, source: "configured" };

  return null;
}
