"use client";

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Input } from "@/components/ui/input";
import {
  SUPPORTED_CURRENCIES,
  type CurrencyCode,
  type ExchangeRates,
  convertCurrency,
} from "@/lib/currency";

type RateSource = "live" | "configured";
type RatesState = { rates: ExchangeRates; sources: Partial<Record<CurrencyCode, RateSource>> } | null;

const CACHE_TTL = 30 * 60 * 1000;
const UNAVAILABLE_TTL = 60 * 1000;
let ratesCache: { value: RatesState; ts: number } | null = null;
let ratesRequest: Promise<RatesState> | null = null;

async function loadRates(): Promise<RatesState> {
  try {
    const res = await fetch("/api/exchange-rates");
    if (!res.ok) return null;
    const data = await res.json();
    return data?.rates ? { rates: data.rates, sources: data.sources ?? {} } : null;
  } catch {
    return null;
  }
}

async function fetchRates(): Promise<RatesState> {
  if (ratesCache && Date.now() - ratesCache.ts < (ratesCache.value ? CACHE_TTL : UNAVAILABLE_TTL)) {
    return ratesCache.value;
  }
  ratesRequest ??= loadRates().then((value) => {
    ratesCache = { value, ts: Date.now() };
    ratesRequest = null;
    return value;
  });
  return ratesRequest;
}

function toDisplayText(baseValue: string, base: CurrencyCode, display: CurrencyCode, rates: ExchangeRates | undefined) {
  if (display === base || !baseValue || !rates) return baseValue;
  const numeric = Number(baseValue);
  if (!Number.isFinite(numeric)) return "";
  const converted = convertCurrency(numeric, base, display, rates);
  return converted === null ? "" : String(Math.round(converted * 100) / 100);
}

interface CurrencyInputProps {
  id?: string;
  /** The amount in `currency`. The USD/EUR toggles only change what is shown and typed. */
  value: string;
  onChange: (value: string) => void;
  currency?: CurrencyCode;
  required?: boolean;
  disabled?: boolean;
  placeholder?: string;
  min?: number;
}

export function CurrencyInput({
  id,
  value,
  onChange,
  currency = "ETB",
  required,
  disabled,
  placeholder = "0",
  min,
}: CurrencyInputProps) {
  const { t } = useTranslation();
  const [ratesState, setRatesState] = useState<RatesState | undefined>(undefined);
  const [displayCurrency, setDisplayCurrency] = useState<CurrencyCode>(currency);
  const [text, setText] = useState(value);
  const [syncedValue, setSyncedValue] = useState(value);
  const [syncedCurrency, setSyncedCurrency] = useState(currency);

  useEffect(() => {
    let active = true;
    fetchRates().then((result) => {
      if (active) setRatesState(result);
    });
    return () => {
      active = false;
    };
  }, []);

  const rates = ratesState?.rates;

  // Resync the typed text only when the parent changes the value or currency itself (e.g. a form reset).
  if (currency !== syncedCurrency) {
    setSyncedCurrency(currency);
    setSyncedValue(value);
    setDisplayCurrency(currency);
    setText(value);
  } else if (value !== syncedValue) {
    setSyncedValue(value);
    setText(toDisplayText(value, currency, displayCurrency, rates));
  }

  function canShow(code: CurrencyCode) {
    return code === currency || Boolean(rates?.[code] && rates?.[currency]);
  }

  function handleInputChange(inputVal: string) {
    setText(inputVal);
    let baseValue = inputVal;
    if (inputVal && displayCurrency !== currency && rates) {
      const converted = convertCurrency(Number(inputVal), displayCurrency, currency, rates);
      baseValue = converted === null || !Number.isFinite(converted) ? "" : String(Math.round(converted));
    }
    setSyncedValue(baseValue);
    onChange(baseValue);
  }

  function handleCurrencySwitch(next: CurrencyCode) {
    if (next === displayCurrency || !canShow(next)) return;
    setDisplayCurrency(next);
    setText(toDisplayText(value, currency, next, rates));
  }

  const unavailableMessage = t("site.exchange_rates_unavailable", {
    defaultValue: "Exchange rates unavailable; enter amounts in ETB",
  });
  const foreignCode = displayCurrency !== currency ? displayCurrency : null;
  const rateNote = (() => {
    if (ratesState === undefined) return null;
    if (!rates) return unavailableMessage;
    if (!foreignCode) return null;
    const perUnit = convertCurrency(1, foreignCode, currency, rates);
    if (perUnit === null) return null;
    const source = ratesState?.sources[foreignCode === "ETB" ? currency : foreignCode];
    const sourceLabel = source === "live"
      ? t("site.live_rate", { defaultValue: "live rate" })
      : t("site.configured_rate", { defaultValue: "rate set by the administrator" });
    return `1 ${foreignCode} = ${perUnit.toLocaleString("en-US", { maximumFractionDigits: 4 })} ${currency} (${sourceLabel}). ${t(
      "site.saved_in_currency",
      { defaultValue: "Saved in {{currency}}.", currency }
    )}`;
  })();

  return (
    <div className="min-w-0 space-y-1">
      <div className="flex min-w-0 flex-wrap items-start gap-2 sm:flex-nowrap sm:gap-0">
        <div className="relative min-w-0 flex-1 basis-40">
          <Input
            id={id}
            type="number"
            inputMode="decimal"
            step="any"
            value={text}
            onChange={(e) => handleInputChange(e.target.value)}
            required={required}
            disabled={disabled}
            placeholder={placeholder}
            min={min}
            className="pr-2 sm:rounded-r-none sm:border-r-0"
          />
        </div>
        <div className="flex h-9 w-full overflow-hidden rounded-md border border-input sm:w-auto sm:shrink-0 sm:rounded-l-none">
          {SUPPORTED_CURRENCIES.map((c) => (
            <button
              key={c}
              type="button"
              onClick={() => handleCurrencySwitch(c)}
              disabled={disabled || !canShow(c)}
              title={!canShow(c) && ratesState !== undefined ? unavailableMessage : undefined}
              className={`flex-1 px-2 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 sm:flex-none ${
                displayCurrency === c
                  ? "bg-primary text-primary-foreground"
                  : "bg-background text-muted-foreground hover:bg-muted"
              } ${c !== SUPPORTED_CURRENCIES[0] ? "border-l border-input" : ""}`}
            >
              {c}
            </button>
          ))}
        </div>
      </div>
      {rateNote && <p className="text-xs text-muted-foreground">{rateNote}</p>}
    </div>
  );
}
