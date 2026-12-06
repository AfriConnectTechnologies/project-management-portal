import { NextResponse } from "next/server";
import { getEtbRate, type EtbRateSource, type ForeignCurrency } from "@/lib/exchange-rates";

export async function GET() {
  const currencies: ForeignCurrency[] = ["USD", "EUR"];
  const results = await Promise.all(currencies.map((currency) => getEtbRate(currency)));

  // Rates are expressed per 1 ETB, the shape convertCurrency in @/lib/currency expects.
  const rates: Record<string, number> = { ETB: 1 };
  const sources: Partial<Record<ForeignCurrency, EtbRateSource>> = {};
  currencies.forEach((currency, index) => {
    const result = results[index];
    if (result) {
      rates[currency] = 1 / result.rate;
      sources[currency] = result.source;
    }
  });

  const available = Object.values(sources);
  if (available.length === 0) {
    return NextResponse.json(
      { error: "Exchange rates unavailable; enter amounts in ETB" },
      { status: 503 }
    );
  }

  return NextResponse.json({
    rates,
    sources,
    source: available.every((source) => source === "live") ? "live" : "configured",
  });
}
