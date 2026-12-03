import { parseCashLedger } from "@/lib/cashLedger";
import { effectiveEarningsDate } from "@/lib/earningsDate";
import { parseHoldingsCashBlock, EMPTY_CASH_BLOCK, type CashBlock } from "@/lib/canonical";
import { currencyUnit } from "@/lib/moverSafety";

import { ownerFunctionResponse, responseError } from "@/lib/ownerFunction";

export interface SheetRange { range: string; values: unknown[][]; formatted: unknown[][] }
export interface SheetBatch { status: "success"; fetched_at: string; ranges: Record<string, SheetRange>; errors: Record<string, string> }
const SOURCE_KEYS = {
  holdings: "HOLDINGS", holdingsCash: "HOLDINGS_CASH", watchlist: "WATCHLIST", layers: "LAYERS", scores: "SCORES",
  scoreLog: "SCORE_LOG", monitor: "MONITOR", disruption: "DISRUPTION", performance: "PERFORMANCE", narrative: "NARRATIVE",
  macroState: "MACRO_STATE", earningsCalendar: "EARNINGS_CALENDAR", cash: "CASH", transactions: "TRANSACTIONS", jisaHoldings: "JISA_HOLDINGS",
} as const;

/** Always treat numeric value as a fraction and scale by 100. For cumulative TWR fields where the sheet API always returns fractions (e.g. 1.294 = 129.4%). */
function parseFractionToPercent(val: any): number {
  if (typeof val === "number") return Number.isFinite(val) ? val * 100 : 0;
  if (typeof val === "string") {
    const cleaned = val.trim().replace(/[,+\s%]/g, "");
    const num = parseFloat(cleaned);
    return Number.isFinite(num) ? num * 100 : 0;
  }
  return 0;
}

const NARRATIVE_FIELDS = [
  "last_updated",
  "macro_regime",
  "posture_rationale",
  "week_priority_1",
  "week_priority_2",
  "week_priority_3",
  "week_watch_1",
  "week_watch_2",
  "week_watch_3",
  "key_risk_this_week",
  "thesis_integrity_note",
  "layer_narrative",
  "reclassification_watch",
  "quarterly_thesis_note",
] as const;

const KNOWN_COLS = [
  "ticker", "name", "layer", "score", "score_date", "substrate", "demand", "moat",
  "valuation", "mgmt", "disruption", "buy_low", "buy_high", "full_thesis",
  "currency", "tier", "action", "change_note", "mv", "account", "aum_pct",
  "g/l", "day", "shares", "price_local", "prev_close_local", "cost_gbp",
  "cost_local", "ccy_val", "code_gf", "code_ft", "prefix", "ma60", "high_52w",
  "low_52w", "add_trigger", "exit_trigger", "notes", "disruption_score",
  "sub_avail", "economics", "govt_support", "demand_vuln", "time_viability",
  "status", "last_checked", "amber_trigger", "red_trigger", "evidence",
  "row_type", "type", "current", "unit", "amber_threshold", "red_threshold",
  "last_updated", "target", "entry target", "current price", "trigger condition",
  "thesis / rationale", "hex color", "key holdings", "gap / notes", "priority",
  "target %", "current %", "%_below_52w_high", "%_above_52w_low",
  "tickername", "mv (£)", "g/l %", "day %", "date", "sipp_mv", "isa_mv",
  "total_mv", "cash_sipp", "cash_isa", "total_cash", "total_sipp", "total_isa",
  "total_value", "deposits_in_period_sipp", "deposits_in_period_isa",
  "deposits_in_period_total", "sub_period_rtn_sipp", "sub_period_rtn_isa",
  "sub_period_rtn_total", "cumulative_twr_sipp", "cumulative_twr_isa",
  "cumulative_twr_total", "jb_mv", "ab_mv", "eb_mv", "cash_jb", "cash_ab",
  "cash_eb", "total_jb", "total_ab", "total_eb", "deposits_in_period_jb",
  "deposits_in_period_ab", "deposits_in_period_eb", "sub_period_rtn_jb",
  "sub_period_rtn_ab", "sub_period_rtn_eb", "cumulative_twr_jb",
  "cumulative_twr_ab", "cumulative_twr_eb",
  "note", "trigger_type", "trigger_price_add", "trigger_price_exit",
  "trigger_price_numeric", "alert_status", "alert_fired_date", "key", "current_value",
  "threshold_amber", "threshold_red", "value", "next_earnings_date", "fiscal_period",
  "confirmed", "sp500_tr", "msci_world_tr", "deploy_target_gbp", "deploy_note",
  "deploy_amount_gbp", "factor_primary", "factor_group", "stack_layer",
  "substrate_level",
  "held_status", "reclass_status", "thesis_age_months", "thesis_first_scored",
  "price_at_first_add", "first_add_date", "price_at_last_score",
  "pct_from_first_add", "pct_from_last_score",
  "bull_base", "bull_stretch", "bear_thesis_weak", "bear_substrate_fail",
  "bull_bear_at_date", "pre_reclass_modifier", "s3_transition_modifier",
];

function normalizeToken(value: any): string {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function stringifyValue(value: any): string {
  return value === null || value === undefined ? "" : String(value).trim();
}

function humanizeKey(value: string) {
  return value
    .toLowerCase()
    .split("_")
    .filter(Boolean)
    .map((part) => part.toUpperCase())
    .join(" ");
}

function populatedCount(row: Record<string, any>) {
  return Object.values(row).filter((v) => v !== null && v !== undefined && String(v).trim() !== "").length;
}

function resolveColumnLabel(label: string) {
  const trimmed = label.trim();
  const labelLower = trimmed.toLowerCase();

  if (/\bticker\b/.test(labelLower)) return "ticker";
  if (labelLower === "layer" || labelLower === "layer name") return "layer";
  if (/\bname\b/.test(labelLower)) return "name";
  if (labelLower.includes("next earnings") || labelLower.includes("next_earnings")) return "next_earnings_date";
  if (labelLower.includes("fiscal period") || labelLower.includes("fiscal_period")) return "fiscal_period";
  // Space-separated variants for watchlist columns
  if (labelLower.includes("trigger price numeric") || labelLower.includes("trigger_price_numeric")) return "trigger_price_numeric";
  if (labelLower.includes("trigger price add") || labelLower.includes("trigger_price_add")) return "trigger_price_add";
  if (labelLower.includes("trigger price exit") || labelLower.includes("trigger_price_exit")) return "trigger_price_exit";
  if (labelLower.includes("trigger type") || labelLower.includes("trigger_type")) return "trigger_type";
  if (labelLower.includes("alert status") || labelLower.includes("alert_status")) return "alert_status";
  if (labelLower.includes("alert fired date") || labelLower.includes("alert_fired_date")) return "alert_fired_date";
  if (labelLower.includes("last checked") || labelLower.includes("last_checked")) return "last_checked";
  if (labelLower.includes("trigger review date") || labelLower.includes("trigger_review_date")) return "trigger_review_date";
  if (labelLower.includes("trigger review note") || labelLower.includes("trigger_review_note")) return "trigger_review_note";
  if (labelLower.includes("factor primary") || labelLower.includes("factor_primary")) return "factor_primary";
  if (labelLower.includes("factor group") || labelLower.includes("factor_group")) return "factor_group";
  if (labelLower.includes("stack layer") || labelLower.includes("stack_layer")) return "stack_layer";
  if (labelLower.includes("substrate level") || labelLower.includes("substrate_level")) return "substrate_level";
  // v3.13: sheet column renamed from VALUATION to MARGIN_OF_SAFETY
  if (labelLower.includes("margin of safety") || labelLower.includes("margin_of_safety") || labelLower === "mos") return "valuation";
  if (labelLower.includes("price at first add") || labelLower.includes("price_at_first_add")) return "price_at_first_add";
  if (labelLower.includes("first add date") || labelLower.includes("first_add_date")) return "first_add_date";
  if (labelLower.includes("price at last score") || labelLower.includes("price_at_last_score")) return "price_at_last_score";
  if (labelLower.includes("pct from first add") || labelLower.includes("pct_from_first_add")) return "pct_from_first_add";
  if (labelLower.includes("pct from last score") || labelLower.includes("pct_from_last_score")) return "pct_from_last_score";
  // Asymmetry quartet — spaced or underscored
  if (labelLower.includes("bull stretch") || labelLower.includes("bull_stretch")) return "bull_stretch";
  if (labelLower.includes("bull base") || labelLower.includes("bull_base")) return "bull_base";
  if (labelLower.includes("bear thesis weak") || labelLower.includes("bear_thesis_weak")) return "bear_thesis_weak";
  if (labelLower.includes("bear substrate fail") || labelLower.includes("bear_substrate_fail")) return "bear_substrate_fail";
  if (labelLower.includes("bull bear at date") || labelLower.includes("bull_bear_at_date")) return "bull_bear_at_date";
  if (labelLower.includes("pre reclass modifier") || labelLower.includes("pre_reclass_modifier")) return "pre_reclass_modifier";
  if (labelLower.includes("s3 transition modifier") || labelLower.includes("s3_transition_modifier")) return "s3_transition_modifier";
  if (labelLower.includes("last updated") || labelLower.includes("last_updated")) return "last_updated";
  if (labelLower.includes("current price")) return "current price";
  if (labelLower.includes("entry target")) return "entry target";
  if (labelLower.includes("trigger condition")) return "trigger condition";
  if (labelLower.includes("thesis / rationale")) return "thesis / rationale";
  if (labelLower.includes("key holdings")) return "key holdings";
  if (labelLower.includes("gap / notes")) return "gap / notes";
  if (labelLower.includes("target %")) return "target %";
  if (labelLower.includes("current %")) return "current %";

  if (!trimmed.includes(" ")) return trimmed;

  const matches = KNOWN_COLS
    .map((known) => ({ known, pos: labelLower.indexOf(known.toLowerCase()) }))
    .filter((match) => match.pos >= 0)
    .sort((a, b) => a.pos - b.pos || b.known.length - a.known.length);

  if (matches.length > 0) return matches[0].known;

  const parts = trimmed.split(/\s+/);
  return parts[parts.length - 1];
}

export function sheetObjectRows(key: string, data: SheetRange): Record<string, any>[] {
  // The live LAYERS range starts with its header on row 2; tolerate headerless fixtures too.
  const layerHeaders = ["layer", "target %", "current %", "mv", "hex color", "key holdings", "gap / notes", "rag"];
  const layerHasHeader = String(data.values[0]?.[0] ?? "").trim().toUpperCase() === "LAYER";
  const headerlessLayers = key === "LAYERS" && !layerHasHeader;
  const headers = headerlessLayers ? layerHeaders : (data.values[0] ?? []).map(v => resolveColumnLabel(String(v ?? "")));
  const offset = headerlessLayers ? 0 : 1;
  const QUARTET_COLS = new Set(["bull_base", "bull_stretch", "bear_thesis_weak", "bear_substrate_fail", "bull_bear_at_date"]);
  const rawRows = data.values.slice(offset).map((cells, rowIndex) => {
    const next: Record<string, any> = {};
    headers.forEach((label, index) => {
      const col = label || `col_${index}`;
      next[col] = cells[index] ?? (key === "SCORES" && QUARTET_COLS.has(col.toLowerCase()) ? data.formatted[rowIndex + offset]?.[index] ?? null : null);
    });
    return next;
  });
  const rowDecisions: Array<{ rowIndex: number; included: boolean; reason: string; ticker: string; name: string }> = [];
  const filtered = rawRows.filter((row: Record<string, any>, rowIndex: number) => {
    const values = Object.values(row);
    const tickerVal = String(row["ticker"] ?? row["TICKER"] ?? row["Ticker"] ?? "").trim();
    const nameVal = String(row["name"] ?? row["NAME"] ?? row["Name"] ?? "").trim();
    const hasContent = values.some((value) => value !== null && value !== undefined && String(value).trim() !== "");
    if (!hasContent) {
      rowDecisions.push({ rowIndex, included: false, reason: "all-cells-empty", ticker: tickerVal, name: nameVal });
      return false;
    }
    const rowType = row["row_type"] ?? row["Row_Type"] ?? row["ROW_TYPE"];
    if (rowType !== null && rowType !== undefined && String(rowType).trim() !== "") {
      rowDecisions.push({ rowIndex, included: true, reason: `row_type=${String(rowType)}`, ticker: tickerVal, name: nameVal });
      return true;
    }
    const keys = Object.keys(row);
    const hasId = keys.some((key) => {
      const lower = key.toLowerCase();
      return (
        (lower.includes("ticker") || lower === "name" || lower === "type" || lower === "date" || lower === "layer" || lower === "key") &&
        row[key] !== null &&
        String(row[key]).trim() !== ""
      );
    });
    if (hasId) {
      rowDecisions.push({ rowIndex, included: true, reason: "has-id-field", ticker: tickerVal, name: nameVal });
      return true;
    }
    const pc = populatedCount(row);
    if (pc >= 3) {
      rowDecisions.push({ rowIndex, included: true, reason: `populatedCount=${pc}`, ticker: tickerVal, name: nameVal });
      return true;
    }
    rowDecisions.push({ rowIndex, included: false, reason: `no-id-and-populatedCount=${pc}`, ticker: tickerVal, name: nameVal });
    return false;
  });

  if (import.meta.env.DEV && key === "WATCHLIST") {
    console.debug(`[watchlist fetchSheet] raw=${rawRows.length} filtered=${filtered.length}`);
    (window as any).__watchlistDebug = {
      ...((window as any).__watchlistDebug ?? {}),
      rawRows,
      filteredRows: filtered,
      rowDecisions,
      fetchedAt: new Date().toISOString(),
    };
  }

  return filtered;

}

export function sheetGrid(data: SheetRange): string[][] {
  const width = Math.max(0, ...data.values.map(r => r.length));
  return data.values.map(row => Array.from({ length: width }, (_, i) => stringifyValue(row[i])));
}

function parseMv(val: any): number {
  if (typeof val === "number") return val;
  if (typeof val === "string") {
    const cleaned = val.replace(/[£,\s]/g, "");
    const num = parseFloat(cleaned);
    if (!isNaN(num)) return num;
  }
  return 0;
}

function parsePercentLike(val: any): number {
  if (typeof val === "number") {
    if (!Number.isFinite(val)) return 0;
    return Math.abs(val) <= 1 ? val * 100 : val;
  }

  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return 0;

    const hasPercentSymbol = trimmed.includes("%");
    const cleaned = trimmed.replace(/[,+\s%]/g, "");
    const num = parseFloat(cleaned);

    if (!Number.isFinite(num)) return 0;
    if (hasPercentSymbol) return num;

    return Math.abs(num) <= 1 ? num * 100 : num;
  }

  return 0;
}

function parseGl(val: any): number {
  return parsePercentLike(val);
}

function parseDay(val: any): number {
  return parsePercentLike(val);
}

function findCol(row: Record<string, any>, ...candidates: string[]): any {
  for (const candidate of candidates) {
    if (row[candidate] !== undefined && row[candidate] !== null) return row[candidate];
  }
  const keys = Object.keys(row);
  for (const candidate of candidates) {
    const lower = candidate.toLowerCase();
    const match = keys.find((key) => key.toLowerCase() === lower);
    if (match && row[match] !== undefined && row[match] !== null) return row[match];
  }
  for (const candidate of candidates) {
    const lower = candidate.toLowerCase();
    const match = keys.find((key) => key.toLowerCase().includes(lower));
    if (match && row[match] !== undefined && row[match] !== null) return row[match];
  }
  return null;
}

function parseNum(val: any): number | null {
  if (typeof val === "number") return val;
  if (typeof val === "string") {
    const num = parseFloat(val.replace(/[^0-9.\-]/g, ""));
    return isNaN(num) ? null : num;
  }
  return null;
}

function parsePct(val: any): number {
  return parsePercentLike(val);
}

/** For performance TWR fields: sheet stores values as whole percentages (e.g. 8.5 = 8.5%). Never multiply. */
function parseRawPct(val: any): number {
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  if (typeof val === "string") {
    const cleaned = val.trim().replace(/[,+\s%]/g, "");
    const num = parseFloat(cleaned);
    return Number.isFinite(num) ? num : 0;
  }
  return 0;
}

function parseSheetDate(val: any): string {
  if (typeof val === "string") {
    const match = val.match(/^Date\((\d+),(\d+),(\d+)\)$/);
    if (match) return `${match[1]}-${String(+match[2] + 1).padStart(2, "0")}-${match[3].padStart(2, "0")}`;
  }
  const text = String(val ?? "").trim();
  const uk = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s.*)?$/.exec(text);
  return uk ? `${uk[3]}-${uk[2].padStart(2, "0")}-${uk[1].padStart(2, "0")}` : text;
}

export function parseHoldings(rows: Record<string, any>[]) {
  return rows
    .filter((row) => {
      const ticker = findCol(row, "TICKER", "ticker");
      const mvRaw = findCol(row, "MV (£)", "MV", "mv", "(£)");
      const mv = parseMv(mvRaw);
      const shares = parseNum(findCol(row, "SHARES", "shares", "Shares"));
      return ticker && String(ticker).trim() !== "" && (mv > 0 || (shares ?? 0) > 0);
    })
    .map((row) => ({
      ticker: String(findCol(row, "TICKER", "ticker") ?? ""),
      name: String(findCol(row, "NAME", "name") ?? ""),
      layer: String(findCol(row, "LAYER", "layer") ?? ""),
      account: String(findCol(row, "Account", "account", "ACCOUNT") ?? ""),
      mv: parseMv(findCol(row, "MV (£)", "mv (£)", "MV", "mv", "(£)")),
      gl: parseGl(findCol(row, "G/L %", "g/l %", "G/L%", "gl", "G/L")),
      day: parseDay(findCol(row, "DAY %", "day %", "Day %", "day", "DAY")),
      aum_pct: parsePct(findCol(row, "AUM_pct", "aum_pct", "AUM_PCT", "AUM %", "aum %")),
      pct_below_52w_high: parsePct(findCol(row, "%_below_52w_high", "%_BELOW_52W_HIGH", "pct_below_52w_high")),
      pct_above_52w_low: parsePct(findCol(row, "%_above_52w_low", "%_ABOVE_52W_LOW", "pct_above_52w_low")),
      notes: String(findCol(row, "NOTES", "notes") ?? ""),
      action: String(findCol(row, "ACTION", "action") ?? "HOLD"),
      price: parseNum(findCol(row, "PRICE_LOCAL", "price_local", "Price_Local")),
      prevClose: parseNum(findCol(row, "PREV_CLOSE_LOCAL", "prev_close_local")),
      currency: String(findCol(row, "CURRENCY", "currency") ?? "USD"),
      costGbp: parseNum(findCol(row, "COST_GBP", "cost_gbp", "Cost_GBP")),
      costLocal: parseNum(findCol(row, "COST_LOCAL", "cost_local", "Cost_Local")),
      shares: parseNum(findCol(row, "SHARES", "shares", "Shares")),
      add_trigger: String(findCol(row, "add_trigger", "ADD_TRIGGER") ?? ""),
      exit_trigger: String(findCol(row, "exit_trigger", "EXIT_TRIGGER") ?? ""),
      trigger_type: String(findCol(row, "trigger_type", "TRIGGER_TYPE") ?? ""),
      trigger_price_add: String(findCol(row, "trigger_price_add", "TRIGGER_PRICE_ADD") ?? ""),
      trigger_price_exit: String(findCol(row, "trigger_price_exit", "TRIGGER_PRICE_EXIT") ?? ""),
      alert_status: String(findCol(row, "alert_status", "ALERT_STATUS") ?? "CLEAR"),
      alert_fired_date: parseSheetDate(findCol(row, "alert_fired_date", "ALERT_FIRED_DATE")),
      ma60: parseNum(findCol(row, "MA60", "ma60", "Ma60")),
      high_52w: parseNum(findCol(row, "HIGH_52w", "HIGH_52W", "high_52w", "High_52w")),
      low_52w: parseNum(findCol(row, "LOW_52w", "LOW_52W", "low_52w", "Low_52w")),
      deploy_target_gbp: parseNum(findCol(row, "deploy_target_gbp", "DEPLOY_TARGET_GBP", "Deploy_Target_GBP")),
      deploy_note: String(findCol(row, "deploy_note", "DEPLOY_NOTE", "Deploy_Note") ?? ""),
      trigger_review_date: String(findCol(row, "trigger_review_date", "TRIGGER_REVIEW_DATE") ?? ""),
      trigger_review_note: String(findCol(row, "trigger_review_note", "TRIGGER_REVIEW_NOTE") ?? ""),
      factor_primary: String(findCol(row, "factor_primary", "FACTOR_PRIMARY", "Factor_Primary") ?? ""),
      factor_group: String(findCol(row, "factor_group", "FACTOR_GROUP", "Factor_Group") ?? ""),
      stack_layer: String(findCol(row, "stack_layer", "STACK_LAYER", "Stack_Layer") ?? ""),
      priceAtFirstAdd: parseNum(findCol(row, "price_at_first_add", "PRICE_AT_FIRST_ADD", "Price_At_First_Add", "price at first add")),
      firstAddDate: parseSheetDate(findCol(row, "first_add_date", "FIRST_ADD_DATE", "First_Add_Date", "first add date")),
      priceAtLastScore: parseNum(findCol(row, "price_at_last_score", "PRICE_AT_LAST_SCORE", "Price_At_Last_Score", "price at last score")),
    }));
}

function parseWatchlist(rows: Record<string, any>[]) {
  return rows
    .map((row) => {
      const currentRawVal = findCol(
        row,
        "current price", "CURRENT PRICE", "Current Price",
        "current_price", "CURRENT_PRICE", "Current_Price",
        "current", "CURRENT", "Current",
        "price", "PRICE", "Price",
        "price_local", "PRICE_LOCAL", "Price_Local",
        "last_price", "LAST_PRICE", "Last_Price",
      );
      return {
        name: String(findCol(row, "name", "NAME", "Name") ?? ""),
        ticker: String(findCol(row, "ticker", "TICKER", "Ticker") ?? ""),
        layer: String(findCol(row, "layer", "LAYER", "Layer") ?? ""),
        entry: String(findCol(row, "entry target", "ENTRY TARGET", "Entry Target") ?? ""),
        current: parseNum(currentRawVal),
        currentRaw: currentRawVal === null || currentRawVal === undefined ? "" : String(currentRawVal),
        trigger: String(findCol(row, "trigger condition", "TRIGGER CONDITION", "Trigger Condition") ?? ""),
        rationale: String(findCol(row, "thesis / rationale", "THESIS / RATIONALE", "Thesis / Rationale") ?? ""),
        status: String(findCol(row, "status", "STATUS", "Status") ?? "WATCH"),
        triggerPriceNumeric: parseNum(findCol(row, "trigger_price_numeric", "TRIGGER_PRICE_NUMERIC")),
        alertStatus: String(findCol(row, "alert_status", "ALERT_STATUS") ?? "WAITING"),
        lastChecked: parseSheetDate(findCol(row, "last_checked", "LAST_CHECKED")),
        triggerReviewDate: parseSheetDate(findCol(row, "trigger_review_date", "TRIGGER_REVIEW_DATE")) ?? "",
        triggerReviewNote: String(findCol(row, "trigger_review_note", "TRIGGER_REVIEW_NOTE") ?? ""),
        deploy_amount_gbp: parseNum(findCol(row, "deploy_amount_gbp", "DEPLOY_AMOUNT_GBP", "Deploy_Amount_GBP")),
        currency: String(findCol(row, "currency", "CURRENCY", "Currency") ?? "USD").trim(),
        factor_group: String(findCol(row, "factor_group", "FACTOR_GROUP", "Factor_Group") ?? ""),
        stack_layer: String(findCol(row, "stack_layer", "STACK_LAYER", "Stack_Layer") ?? ""),
        priceAtFirstAdd: parseNum(findCol(row, "price_at_first_add", "PRICE_AT_FIRST_ADD", "Price_At_First_Add", "price at first add")),
        firstAddDate: parseSheetDate(findCol(row, "first_add_date", "FIRST_ADD_DATE", "First_Add_Date", "first add date")),
        priceAtLastScore: parseNum(findCol(row, "price_at_last_score", "PRICE_AT_LAST_SCORE", "Price_At_Last_Score", "price at last score")),
        // ── New columns AA:AE (taxonomy v2) ──
        brokerGated: String(findCol(row, "broker_gated", "BROKER_GATED", "Broker_Gated", "broker gated") ?? "").trim().toUpperCase(),
        archiveReason: String(findCol(row, "archive_reason", "ARCHIVE_REASON", "Archive_Reason", "archive reason") ?? "").trim(),
        researchQuestion: String(findCol(row, "research_question", "RESEARCH_QUESTION", "Research_Question", "research question") ?? "").trim(),
        promotionTrigger: String(findCol(row, "promotion_trigger", "PROMOTION_TRIGGER", "Promotion_Trigger", "promotion trigger") ?? "").trim(),
        band: String(findCol(row, "band", "BAND", "Band") ?? "").trim(),
        archivePrice: parseNum(findCol(row, "archive_price", "ARCHIVE_PRICE", "Archive_Price", "archive price")),
      };
    })
    .filter((item) => item.name.trim() !== "" || item.ticker.trim() !== "");
}

function parseLayers(rows: Record<string, any>[]) {
  const SKIP = ["LAYER", ""];
  return rows
    .map((row) => {
      const targetRaw = findCol(row, "target %", "TARGET %", "TARGET%", "target") ?? row["col_2"];
      const currentRaw = findCol(row, "current %", "CURRENT %", "CURRENT%", "current") ?? row["col_3"];
      const layerName = String(findCol(row, "layer", "LAYER", "name", "NAME") ?? row["MV (£)"] ?? "").trim();
      return {
        name: layerName,
        target: parsePct(targetRaw),
        current: parsePct(currentRaw),
        mv: parseMv(findCol(row, "mv (£)", "MV (£)", "mv", "MV") ?? row["col_4"]),
        hexColor: String(findCol(row, "hex color", "Hex Color", "hex_color") ?? row["col_5"] ?? ""),
        keyHoldings: String(findCol(row, "key holdings", "Key Holdings", "key_holdings") ?? row["col_6"] ?? ""),
        gapNotes: String(findCol(row, "gap / notes", "Gap / Notes", "gap_notes") ?? row["col_7"] ?? ""),
        priority: String(findCol(row, "priority", "Priority", "PRIORITY") ?? ""),
      };
    })
    .filter((l) => !SKIP.includes(l.name.toUpperCase()));
}

function parseScores(rows: Record<string, any>[]) {
  return rows
    .filter((row) => {
      const rowType = findCol(row, "row_type", "Row_Type", "ROW_TYPE");
      if (rowType) {
        const normalized = String(rowType).trim().toLowerCase();
        return normalized === "data" || normalized === "watchlist";
      }
      const ticker = String(findCol(row, "ticker", "TICKER") ?? "").trim();
      return ticker !== "" && !ticker.includes(" ");
    })
    .map((row) => ({
      ticker: String(row["ticker"] ?? row["TICKER"] ?? ""),
      name: String(findCol(row, "tickerName", "TICKERNAME", "name", "NAME") ?? ""),
      layer: String(findCol(row, "Layer", "layer", "LAYER") ?? ""),
      tier: String(findCol(row, "tier", "TIER") ?? ""),
      action: String(findCol(row, "action", "ACTION") ?? ""),
      score: typeof row["score"] === "number" ? row["score"] : null,
      scoreDate: row["score_date"] ?? null,
      substrate: typeof row["substrate"] === "number" ? row["substrate"] : null,
      demand: typeof row["demand"] === "number" ? row["demand"] : null,
      moat: typeof row["moat"] === "number" ? row["moat"] : null,
      valuation: typeof row["valuation"] === "number" ? row["valuation"] : null,
      mgmt: typeof row["mgmt"] === "number" ? row["mgmt"] : null,
      disruption: typeof row["disruption"] === "number" ? row["disruption"] : null,
      buyLow: typeof row["buy_low"] === "number" ? row["buy_low"] : null,
      buyHigh: typeof row["buy_high"] === "number" ? row["buy_high"] : null,
      fullThesis: String(row["full_thesis"] ?? ""),
      currency: String(row["currency"] ?? "USD"),
      changeNote: String(row["change_note"] ?? ""),
      heldStatus: String(findCol(row, "Held_Status", "held_status", "HELD_STATUS") ?? ""),
      reclassStatus: String(findCol(row, "RECLASS_STATUS", "reclass_status", "Reclass_Status") ?? ""),
      thesisAgeMonths: parseNum(findCol(row, "THESIS_AGE_MONTHS", "thesis_age_months", "Thesis_Age_Months")),
      returnProfile: String(findCol(row, "RETURN_PROFILE", "return_profile", "Return_Profile") ?? ""),
      compounderSubtype: String(findCol(row, "COMPOUNDER_SUBTYPE", "compounder_subtype", "Compounder_Subtype") ?? ""),
      substrateLevel: String(findCol(row, "SUBSTRATE_LEVEL", "substrate_level", "Substrate_Level") ?? ""),
      stackLayer: String(findCol(row, "STACK_LAYER", "stack_layer", "Stack_Layer") ?? ""),
      priceAtFirstAdd: parseNum(findCol(row, "price_at_first_add", "PRICE_AT_FIRST_ADD", "Price_At_First_Add", "price at first add")),
      firstAddDate: parseSheetDate(findCol(row, "first_add_date", "FIRST_ADD_DATE", "First_Add_Date", "first add date")),
      priceAtLastScore: parseNum(findCol(row, "price_at_last_score", "PRICE_AT_LAST_SCORE", "Price_At_Last_Score", "price at last score")),
      // Stage 2 classification (AB-AC)
      stage2Subclass: String(findCol(row, "STAGE2_SUBCLASS", "stage2_subclass", "Stage2_Subclass") ?? ""),
      chinaExposureFlag: String(findCol(row, "CHINA_EXPOSURE_FLAG", "china_exposure_flag", "China_Exposure_Flag") ?? ""),
      // Substrate stage (AG)
      substrateStage: String(findCol(row, "SUBSTRATE_STAGE", "substrate_stage", "Substrate_Stage") ?? ""),
      // Stellar Type + Reject + Anchor pathway (AH-AJ)
      stellarType: String(findCol(row, "STELLAR_TYPE", "stellar_type", "Stellar_Type") ?? ""),
      rejectReason: String(findCol(row, "REJECT_REASON", "reject_reason", "Reject_Reason") ?? ""),
      anchorSizingPathway: String(findCol(row, "ANCHOR_SIZING_PATHWAY", "anchor_sizing_pathway", "Anchor_Sizing_Pathway") ?? ""),
      // Asymmetry quartet (AK-AO)
      bullBase: parseNum(findCol(row, "bull_base", "BULL_BASE", "Bull_Base", "BULL BASE", "Bull Base", "bull base")),
      bullStretch: parseNum(findCol(row, "bull_stretch", "BULL_STRETCH", "Bull_Stretch", "BULL STRETCH", "Bull Stretch", "bull stretch")),
      bearThesisWeak: parseNum(findCol(row, "bear_thesis_weak", "BEAR_THESIS_WEAK", "Bear_Thesis_Weak", "BEAR THESIS WEAK", "Bear Thesis Weak", "bear thesis weak")),
      bearSubstrateFail: parseNum(findCol(row, "bear_substrate_fail", "BEAR_SUBSTRATE_FAIL", "Bear_Substrate_Fail", "BEAR SUBSTRATE FAIL", "Bear Substrate Fail", "bear substrate fail")),
      bullBearAtDate: parseSheetDate(findCol(row, "bull_bear_at_date", "BULL_BEAR_AT_DATE", "Bull_Bear_At_Date", "BULL BEAR AT DATE", "Bull Bear At Date", "bull bear at date")),
      // Modifiers (AP-AQ)
      preReclassModifier: parseNum(findCol(row, "PRE_RECLASS_MODIFIER", "pre_reclass_modifier", "Pre_Reclass_Modifier")),
      s3TransitionModifier: parseNum(findCol(row, "S3_TRANSITION_MODIFIER", "s3_transition_modifier", "S3_Transition_Modifier")),
      // IRR-BB fields (AR-AS) [v3.12]
      bbTargetDate: parseSheetDate(findCol(row, "BB_TARGET_DATE", "bb_target_date", "Bb_Target_Date")),
      divYield: parseNum(findCol(row, "DIV_YIELD", "div_yield", "Div_Yield")),
      // Live IRR-BB formula output (col AU) — display/gating only
      irrBbSheet: parseNum(findCol(row, "IRR_BB", "irr_bb", "IRR-BB", "IRR BB", "Irr_Bb", "IRR_BB_PCT", "irr_bb_pct")),
      // Raw AU cell (R23 parses strictly: blank, #N/A or text = not evaluated)
      irrHoldRaw: findCol(row, "irr_hold", "IRR_HOLD", "IRR-HOLD", "IRR HOLD") as unknown,
      irrBbRaw: findCol(row, "IRR_BB", "irr_bb", "IRR-BB", "IRR BB", "Irr_Bb", "IRR_BB_PCT", "irr_bb_pct") as unknown,
      // LIVE_PRICE (col AT) — R23 card text only
      livePrice: parseNum(findCol(row, "LIVE_PRICE", "live_price", "Live_Price", "LIVE PRICE")),
      // Live asymmetry formula output (col AV) — canonical
      asymSheet: parseNum(findCol(row, "ASYM", "asym", "Asym")),
      rowType: String(findCol(row, "row_type", "Row_Type", "ROW_TYPE") ?? "data").trim().toLowerCase(),
      framework: String(findCol(row, "FRAMEWORK", "framework", "Framework") ?? ""),
    }));

}

function parseScoreLog(rows: Record<string, any>[]) {
  return rows.map((row) => ({
    date: row["date"] ?? row["DATE"] ?? null,
    ticker: String(row["ticker"] ?? row["TICKER"] ?? ""),
    score: typeof row["score"] === "number" ? row["score"] : null,
    substrate: typeof row["substrate"] === "number" ? row["substrate"] : null,
    demand: typeof row["demand"] === "number" ? row["demand"] : null,
    moat: typeof row["moat"] === "number" ? row["moat"] : null,
    valuation: typeof row["valuation"] === "number" ? row["valuation"] : null,
    mgmt: typeof row["mgmt"] === "number" ? row["mgmt"] : null,
    disruption: typeof row["disruption"] === "number" ? row["disruption"] : null,
    changeNote: String(row["change_note"] ?? row["CHANGE_NOTE"] ?? ""),
  }));
}

function parseMonitor(rows: Record<string, any>[]) {
  return rows.map((row) => ({
    type: normalizeToken(findCol(row, "type", "TYPE", "category", "CATEGORY", "section", "SECTION") ?? ""),
    name: String(findCol(row, "name", "NAME", "key", "KEY", "metric", "METRIC") ?? ""),
    current: findCol(row, "current", "CURRENT", "value", "VALUE") ?? null,
    unit: String(findCol(row, "unit", "UNIT") ?? ""),
    amberThreshold: findCol(row, "amber_threshold", "AMBER_THRESHOLD") ?? null,
    redThreshold: findCol(row, "red_threshold", "RED_THRESHOLD") ?? null,
    status: String(findCol(row, "status", "STATUS") ?? ""),
    lastUpdated: findCol(row, "last_updated", "LAST_UPDATED"),
    notes: String(findCol(row, "notes", "NOTES", "detail", "DETAIL", "evidence", "EVIDENCE") ?? ""),
  }));
}

function parseDisruption(rows: Record<string, any>[]) {
  return rows
    .filter((row) => {
      const rowType = findCol(row, "row_type", "Row_Type", "ROW_TYPE");
      if (rowType) {
        const normalized = String(rowType).trim().toLowerCase();
        return normalized === "data" || normalized === "watchlist";
      }
      const ticker = findCol(row, "ticker", "TICKER");
      return ticker && String(ticker).trim() !== "" && !String(ticker).includes("LAYER") && !String(ticker).includes("HOLDINGS") && !String(ticker).includes("WATCHLIST") && !String(ticker).includes("HEDGE");
    })
    .map((row) => ({
      ticker: String(findCol(row, "ticker", "TICKER") ?? ""),
      name: String(findCol(row, "name", "NAME") ?? ""),
      layer: String(findCol(row, "layer", "LAYER") ?? ""),
      disruptionScore: parseNum(findCol(row, "disruption_score", "DISRUPTION_SCORE")),
      subAvail: parseNum(findCol(row, "sub_avail", "SUB_AVAIL")),
      economics: parseNum(findCol(row, "economics", "ECONOMICS")),
      govtSupport: parseNum(findCol(row, "govt_support", "GOVT_SUPPORT")),
      demandVuln: parseNum(findCol(row, "demand_vuln", "DEMAND_VULN")),
      timeViability: parseNum(findCol(row, "time_viability", "TIME_VIABILITY")),
      status: String(findCol(row, "status", "STATUS") ?? ""),
      lastChecked: findCol(row, "last_checked", "LAST_CHECKED"),
      amberTrigger: String(findCol(row, "amber_trigger", "AMBER_TRIGGER") ?? ""),
      redTrigger: String(findCol(row, "red_trigger", "RED_TRIGGER") ?? ""),
      evidence: String(findCol(row, "evidence", "EVIDENCE") ?? ""),
    }));
}

function parsePerformance(rows: Record<string, any>[]) {
  return rows
    .filter((row) => {
      const date = findCol(row, "date", "Date", "DATE");
      return date !== null && date !== undefined;
    })
    .map((row) => ({
      date: parseSheetDate(findCol(row, "date", "Date", "DATE")),
      sippMv: parseMv(findCol(row, "sipp_mv", "SIPP_MV", "SIPP MV")),
      isaMv: parseMv(findCol(row, "isa_mv", "ISA_MV", "ISA MV")),
      totalMv: parseMv(findCol(row, "total_mv", "TOTAL_MV", "Total MV")),
      cashSipp: parseMv(findCol(row, "cash_sipp", "CASH_SIPP", "Cash SIPP")),
      cashIsa: parseMv(findCol(row, "cash_isa", "CASH_ISA", "Cash ISA")),
      totalCash: parseMv(findCol(row, "total_cash", "TOTAL_CASH", "Total Cash")),
      totalSipp: parseMv(findCol(row, "total_sipp", "TOTAL_SIPP", "Total SIPP")),
      totalIsa: parseMv(findCol(row, "total_isa", "TOTAL_ISA", "Total ISA")),
      totalValue: parseMv(findCol(row, "total_value", "TOTAL_VALUE", "Total Value")),
      depositsSipp: parseMv(findCol(row, "deposits_in_period_sipp", "DEPOSITS_IN_PERIOD_SIPP")),
      depositsIsa: parseMv(findCol(row, "deposits_in_period_isa", "DEPOSITS_IN_PERIOD_ISA")),
      depositsTotal: parseMv(findCol(row, "deposits_in_period_total", "DEPOSITS_IN_PERIOD_TOTAL")),
      subPeriodRtnSipp: parsePercentLike(findCol(row, "sub_period_rtn_sipp", "SUB_PERIOD_RTN_SIPP")),
      subPeriodRtnIsa: parsePercentLike(findCol(row, "sub_period_rtn_isa", "SUB_PERIOD_RTN_ISA")),
      subPeriodRtnTotal: parsePercentLike(findCol(row, "sub_period_rtn_total", "SUB_PERIOD_RTN_TOTAL")),
      cumulativeTwrSipp: parseFractionToPercent(findCol(row, "cumulative_twr_sipp", "CUMULATIVE_TWR_SIPP")),
      cumulativeTwrIsa: parseFractionToPercent(findCol(row, "cumulative_twr_isa", "CUMULATIVE_TWR_ISA")),
      cumulativeTwrTotal: parseFractionToPercent(findCol(row, "cumulative_twr_total", "CUMULATIVE_TWR_TOTAL")),
      sp500Tr: parseFractionToPercent(findCol(row, "sp500_tr", "SP500_TR", "S&P500_TR")),
      msciWorldTr: parseFractionToPercent(findCol(row, "msci_world_tr", "MSCI_WORLD_TR", "MSCI World TR")),
      note: String(findCol(row, "note", "Note", "NOTE") ?? ""),
      // JISA columns
      jbMv: parseMv(findCol(row, "jb_mv", "JB_MV")),
      abMv: parseMv(findCol(row, "ab_mv", "AB_MV")),
      ebMv: parseMv(findCol(row, "eb_mv", "EB_MV")),
      cashJb: parseMv(findCol(row, "cash_jb", "CASH_JB")),
      cashAb: parseMv(findCol(row, "cash_ab", "CASH_AB")),
      cashEb: parseMv(findCol(row, "cash_eb", "CASH_EB")),
      totalJb: parseMv(findCol(row, "total_jb", "TOTAL_JB")),
      totalAb: parseMv(findCol(row, "total_ab", "TOTAL_AB")),
      totalEb: parseMv(findCol(row, "total_eb", "TOTAL_EB")),
      depositsJb: parseMv(findCol(row, "deposits_in_period_jb", "DEPOSITS_IN_PERIOD_JB")),
      depositsAb: parseMv(findCol(row, "deposits_in_period_ab", "DEPOSITS_IN_PERIOD_AB")),
      depositsEb: parseMv(findCol(row, "deposits_in_period_eb", "DEPOSITS_IN_PERIOD_EB")),
      subPeriodRtnJb: parsePercentLike(findCol(row, "sub_period_rtn_jb", "SUB_PERIOD_RTN_JB")),
      subPeriodRtnAb: parsePercentLike(findCol(row, "sub_period_rtn_ab", "SUB_PERIOD_RTN_AB")),
      subPeriodRtnEb: parsePercentLike(findCol(row, "sub_period_rtn_eb", "SUB_PERIOD_RTN_EB")),
      cumulativeTwrJb: parseFractionToPercent(findCol(row, "cumulative_twr_jb", "CUMULATIVE_TWR_JB")),
      cumulativeTwrAb: parseFractionToPercent(findCol(row, "cumulative_twr_ab", "CUMULATIVE_TWR_AB")),
      cumulativeTwrEb: parseFractionToPercent(findCol(row, "cumulative_twr_eb", "CUMULATIVE_TWR_EB")),
    }));
}

export type LiveNarrativeData = Record<(typeof NARRATIVE_FIELDS)[number], string>;

function createEmptyNarrativeData(): LiveNarrativeData {
  return Object.fromEntries(NARRATIVE_FIELDS.map((field) => [field, ""])) as LiveNarrativeData;
}

function parseNarrativeData(grid: string[][]): LiveNarrativeData {
  const headers = grid[0] ?? [];
  const values = grid[1] ?? [];
  const next = createEmptyNarrativeData();

  headers.forEach((header, index) => {
    const key = normalizeToken(header);
    if ((NARRATIVE_FIELDS as readonly string[]).includes(key)) {
      const rawValue = values[index] ?? "";
      next[key as keyof LiveNarrativeData] = key === "last_updated" ? parseSheetDate(rawValue) : rawValue;
    }
  });

  return next;
}

export interface LiveMacroStateRow {
  key: string;
  currentValue: string;
  thresholdAmber: string;
  thresholdRed: string;
  status: string;
  lastUpdated: string;
  note: string;
}

export type LiveMacroState = Record<string, LiveMacroStateRow>;

function parseMacroState(grid: string[][]): LiveMacroState {
  return grid.slice(1).reduce<LiveMacroState>((acc, row) => {
    const key = stringifyValue(row[0]);
    if (!key) return acc;
    acc[key] = {
      key,
      currentValue: stringifyValue(row[1]),
      thresholdAmber: stringifyValue(row[2]),
      thresholdRed: stringifyValue(row[3]),
      status: stringifyValue(row[4]),
      lastUpdated: parseSheetDate(row[5]),
      note: stringifyValue(row[6]),
    };
    return acc;
  }, {});
}

function parseMacroStateRows(macroState: LiveMacroState) {
  return Object.values(macroState);
}

function readMacroNumber(macroState: LiveMacroState, key: string) {
  return parseNum(macroState[key]?.currentValue);
}

function readMacroString(macroState: LiveMacroState, key: string) {
  return stringifyValue(macroState[key]?.currentValue || macroState[key]?.status);
}

function parseMacroBanner(macroState: LiveMacroState, narrativeData: LiveNarrativeData) {
  const banner = {
    vix: readMacroNumber(macroState, "VIX"),
    sp500YtdPct: parsePct(macroState["SP500_YTD_PCT"]?.currentValue),
    goldUsd: readMacroNumber(macroState, "GOLD_USD"),
    pauseActive: readMacroString(macroState, "PAUSE_ACTIVE"),
    earningsBlackout: readMacroString(macroState, "EARNINGS_BLACKOUT"),
    posture: narrativeData.macro_regime,
    headline: narrativeData.posture_rationale,
  };
  return Object.values(banner).some((value) => value !== null && value !== "") ? banner : null;
}

const RISK_CONTROL_KEYS = ["SGLD_AUM_PCT", "TOP5_CONCENTRATION", "HEDGE_FLOOR_PCT", "BIO_TWIN_RISK_PCT"] as const;

function parseRiskControls(macroState: LiveMacroState) {
  return RISK_CONTROL_KEYS
    .map((key) => macroState[key])
    .filter(Boolean)
    .map((row) => ({
      key: row.key,
      label: humanizeKey(row.key),
      threshold: [
        row.thresholdAmber ? `AMBER ${row.thresholdAmber}` : "",
        row.thresholdRed ? `RED ${row.thresholdRed}` : "",
      ].filter(Boolean).join(" · "),
      status: row.status || "MONITOR",
      detail: row.note,
      current: row.currentValue,
    }));
}

const WEEKLY_TRIGGER_KEYS = ["SP500_WEEKLY_MOVE", "URANIUM_WEEKLY_MOVE", "OIL_BRENT_USD", "HORMUZ_STATUS"] as const;

function parseWeeklyTriggers(macroStateRows: LiveMacroStateRow[]) {
  const directMatches = macroStateRows.filter((row) => WEEKLY_TRIGGER_KEYS.includes(row.key as (typeof WEEKLY_TRIGGER_KEYS)[number]));
  const sourceRows = directMatches.length > 0 ? directMatches : macroStateRows.slice(-5);

  return sourceRows
    .filter((row) => row.key)
    .map((row) => ({
      key: row.key,
      name: humanizeKey(row.key),
      status: row.status || "CLEAR",
      note: row.note || row.currentValue,
      current: row.currentValue,
      threshold: [
        row.thresholdAmber ? `AMBER ${row.thresholdAmber}` : "",
        row.thresholdRed ? `RED ${row.thresholdRed}` : "",
      ].filter(Boolean).join(" · "),
    }));
}

function parseEarningsCalendar(rows: Record<string, any>[]) {
  const today = new Date().toISOString().slice(0, 10);
  return rows
    .map((row) => {
      const confirmedRaw = findCol(row, "confirmed", "CONFIRMED");
      const sheetDate = parseSheetDate(findCol(row, "next_earnings_date", "NEXT_EARNINGS_DATE", "next earnings date"));
      const sheetConfirmed =
        confirmedRaw === true ||
        String(confirmedRaw ?? "")
          .trim()
          .toUpperCase() === "TRUE";
      // I:L verified columns (daily run / live sessions); see src/lib/earningsDate.ts
      const eff = effectiveEarningsDate(
        {
          sheetDate,
          sheetConfirmed,
          verifiedDate: parseSheetDate(findCol(row, "verified_date", "VERIFIED_DATE")),
          verifiedClass: String(findCol(row, "verified_class", "VERIFIED_CLASS") ?? ""),
          verifyNote: String(findCol(row, "verify_note", "VERIFY_NOTE") ?? ""),
        },
        today,
      );
      return {
        ticker: String(findCol(row, "ticker", "TICKER") ?? ""),
        nextEarningsDate: eff.date,
        fiscalPeriod: String(findCol(row, "fiscal_period", "FISCAL_PERIOD", "fiscal period") ?? ""),
        confirmed: eff.confirmed,
        dateSource: eff.source,
        verifiedClass: eff.verifiedClass,
        lastUpdated: parseSheetDate(findCol(row, "last_updated", "LAST_UPDATED")),
      };
    })
    .filter((item) => item.ticker.trim() !== "" && item.nextEarningsDate.trim() !== "");
}

export type LiveHolding = ReturnType<typeof parseHoldings>[number];
export type LiveWatchItem = ReturnType<typeof parseWatchlist>[number];
export type LiveLayer = ReturnType<typeof parseLayers>[number];
export type LiveScore = ReturnType<typeof parseScores>[number];
export type LiveScoreLog = ReturnType<typeof parseScoreLog>[number];
export type LiveMonitor = ReturnType<typeof parseMonitor>[number];
export type LiveDisruption = ReturnType<typeof parseDisruption>[number];
export type LivePerformance = ReturnType<typeof parsePerformance>[number];
export type LiveMacroBanner = NonNullable<ReturnType<typeof parseMacroBanner>>;
export type LiveRiskControl = ReturnType<typeof parseRiskControls>[number];
export type LiveWeeklyTrigger = ReturnType<typeof parseWeeklyTriggers>[number];
export type LiveEarningsCalendarItem = ReturnType<typeof parseEarningsCalendar>[number];

function parseTransactions(rows: Record<string, any>[]) {
  return rows
    .map((row, idx) => {
      const dateRaw = row["col_0"] ?? findCol(row, "date", "DATE", "Date");
      const account = String(row["col_1"] ?? findCol(row, "account", "ACCOUNT", "Account") ?? "");
      const ticker = String(row["col_2"] ?? findCol(row, "ticker", "TICKER", "Ticker") ?? "");
      const action = String(row["col_3"] ?? findCol(row, "action", "ACTION", "Action") ?? "");
      const shares = parseNum(row["col_4"] ?? findCol(row, "shares", "SHARES", "Shares"));
      const price = parseNum(row["col_5"] ?? findCol(row, "price", "PRICE", "Price"));
      const currency = String(row["col_6"] ?? findCol(row, "currency", "CURRENCY", "Ccy") ?? "USD");
      const fxRate = parseNum(row["col_7"] ?? findCol(row, "fx_rate", "FX_RATE", "FX Rate"));
      const valueGbp = parseNum(row["col_8"] ?? findCol(row, "value_gbp", "VALUE_GBP", "Value GBP", "Value (£)"));
      const tranche = String(row["col_9"] ?? findCol(row, "tranche", "TRANCHE", "Tranche") ?? "");
      const trigger = String(row["col_10"] ?? findCol(row, "trigger", "TRIGGER", "Trigger") ?? "");
      const rationale = String(row["col_11"] ?? findCol(row, "rationale", "RATIONALE", "Rationale") ?? "");
      const scoreAtEntry = parseNum(row["col_12"] ?? findCol(row, "score_at_entry", "SCORE_AT_ENTRY", "Score"));
      const layerName = String(row["col_13"] ?? findCol(row, "layer", "LAYER", "Layer") ?? "");
      const linkedScoreLog = String(row["col_14"] ?? "");
      return {
        date: parseSheetDate(dateRaw),
        account: account.trim(),
        ticker: ticker.trim(),
        action: action.trim().toUpperCase(),
        shares,
        price,
        currency: currency.trim(),
        fxRate,
        valueGbp,
        tranche: tranche.trim(),
        layer: layerName.trim(),
        trigger: trigger.trim(),
        rationale: rationale.trim(),
        scoreAtEntry,
        linkedScoreLog: linkedScoreLog.trim(),
      };
    })
    .filter((t) => t.ticker !== "" && t.action !== "" && t.date !== "");
}

export type LiveTransaction = ReturnType<typeof parseTransactions>[number];

export interface JisaChildTotals {
  mv: number;       // Holdings MV in GBP (from sheet TOTAL row)
  cash: number;     // Cash balance in GBP
  portfolio: number; // mv + cash
}

export interface JisaParseResult {
  holdings: {
    child: string; ticker: string; name: string; type: string; layer: string;
    shares: number | null; priceLocal: number | null; currency: string;
    mvGbp: number | null; weightPct: number | null; costGbp: number | null;
    glPct: number | null; codeGf: string; targetPct: number | null; notes: string;
  }[];
  totals: Record<string, JisaChildTotals>;
}

function parseJisaHoldings(grid: string[][]): JisaParseResult {
  // Wide/pivoted layout: each row = one stock, child-specific data in columns
  // A=Pillar/Layer, B=Target%, C=Ticker, D=Name, E=FX (currency code), I=price_local
  // M/N/O = Shares (JB/AB/EB), S/T/U = MV£ (GBP, authoritative), Y/Z/AA = Weight%
  // AB/AC/AD = Cost (LOCAL ccy), AE/AF/AG = GL£ (GBP), AH/AI/AJ = GL%
  const CHILDREN_MAP = [
    { child: "Bear",  sharesCol: 12, mvGbpCol: 18, weightCol: 24, costCol: 27, glGbpCol: 30, glPctCol: 33 },
    { child: "Alfie", sharesCol: 13, mvGbpCol: 19, weightCol: 25, costCol: 28, glGbpCol: 31, glPctCol: 34 },
    { child: "Edie",  sharesCol: 14, mvGbpCol: 20, weightCol: 26, costCol: 29, glGbpCol: 32, glPctCol: 35 },
  ];

  // Locate FX rates (rows with currency labels in col A and rates somewhere on the row)
  // The sheet typically has rows like: USD | rate ; EUR | rate near rows 13-14
  const fxRates: Record<string, number> = { GBP: 1, GBX: 0.01 };
  for (const row of grid) {
    if (!row || row.length < 2) continue;
    const labelRaw = String(row[0] ?? "").trim().toUpperCase();
    if (!labelRaw) continue;
    // Look for short currency tokens
    const ccyMatch = labelRaw.match(/\b(USD|EUR|GBP|GBX|CHF|JPY|CAD|AUD|HKD)\b/);
    if (!ccyMatch) continue;
    const ccy = ccyMatch[1];
    if (fxRates[ccy] !== undefined && ccy !== "USD" && ccy !== "EUR") continue;
    // Find first numeric value in row > 0
    for (let c = 1; c < row.length; c++) {
      const n = parseNum(row[c]);
      if (n !== null && n > 0 && n < 100) { // sane FX range
        fxRates[ccy] = n;
        break;
      }
    }
  }

  const fxToGbp = (ccy: string): number => {
    const unit = currencyUnit(ccy);
    // Pence BEFORE pounds: "GBp".toUpperCase() === "GBP", so a pounds-first test misreads pence 100x.
    if (unit === "GBX") return 0.01;
    if (!unit || unit === "GBP") return 1;
    return fxRates[unit] ?? 1;
  };

  // Extract authoritative totals from FIXED rows in JISA_HOLDINGS sheet:
  //   Row 17 (idx 16) cols A/B/C = Holdings MV (GBP) for Bear/Alfie/Edie
  //   Row 18 (idx 17) cols A/B/C = Cash balances
  //   Row 20 (idx 19) cols A/B/C = Total Portfolio (Holdings + Cash)
  const totals: Record<string, JisaChildTotals> = {
    Bear: { mv: 0, cash: 0, portfolio: 0 },
    Alfie: { mv: 0, cash: 0, portfolio: 0 },
    Edie: { mv: 0, cash: 0, portfolio: 0 },
  };
  const readTriple = (rowIdx: number): [number, number, number] => {
    const r = grid[rowIdx] || [];
    return [parseMv(r[0]), parseMv(r[1]), parseMv(r[2])];
  };
  const [bMv, aMv, eMv] = readTriple(16);
  const [bCash, aCash, eCash] = readTriple(17);
  const [bPort, aPort, ePort] = readTriple(19);
  totals.Bear.mv = bMv;   totals.Alfie.mv = aMv;   totals.Edie.mv = eMv;
  totals.Bear.cash = bCash; totals.Alfie.cash = aCash; totals.Edie.cash = eCash;
  totals.Bear.portfolio = bPort || (bMv + bCash);
  totals.Alfie.portfolio = aPort || (aMv + aCash);
  totals.Edie.portfolio = ePort || (eMv + eCash);

  const holdings: JisaParseResult["holdings"] = [];

  for (const row of grid) {
    const ticker = (row[2] ?? "").trim();
    const layer = (row[0] ?? "").trim();
    if (!ticker || ticker.toUpperCase() === "TOTAL" || ticker.toUpperCase() === "TICKER") continue;
    if (layer.toUpperCase() === "PILLAR" || layer === "") continue;

    const targetPct = parsePct(row[1]);
    const name = (row[3] ?? "").trim();
    const currency = (row[4] ?? "GBP").trim();
    const priceLocal = parseNum(row[8]);
    const fx = fxToGbp(currency);

    for (const cm of CHILDREN_MAP) {
      const shares = parseNum(row[cm.sharesCol]);
      if (!shares || shares === 0) continue;

      const costLocal = parseNum(row[cm.costCol]) || 0;
      const glGbp = parseNum(row[cm.glGbpCol]) || 0;
      const mvGbpDirect = parseNum(row[cm.mvGbpCol]);
      // MV£ cols S/T/U are authoritative GBP values; fall back to shares × price × fx
      const mvGbp = mvGbpDirect !== null && mvGbpDirect > 0
        ? mvGbpDirect
        : (priceLocal !== null ? shares * priceLocal * fx : (costLocal * fx) + glGbp);
      const costGbp = costLocal * fx;
      const weightPct = parsePct(row[cm.weightCol]);
      const glPct = parsePct(row[cm.glPctCol]);

      holdings.push({
        child: cm.child,
        ticker,
        name,
        type: "",
        layer,
        shares,
        priceLocal,
        currency,
        mvGbp,
        weightPct,
        costGbp,
        glPct,
        codeGf: (row[5] ?? "").trim(),
        targetPct,
        notes: "",
      });
    }
  }

  console.log("[JISA] FX rates:", fxRates, "Totals:", totals);
  return { holdings, totals };
}

export type LiveJisaHolding = JisaParseResult["holdings"][number];
export type LiveJisaTotals = Record<string, JisaChildTotals>;

export type SourceKey =
  | "holdings" | "holdingsCash" | "watchlist" | "layers" | "scores" | "scoreLog" | "monitor"
  | "disruption" | "performance" | "narrative" | "macroState" | "earningsCalendar"
  | "cash" | "transactions" | "jisaHoldings";

export interface SourceResult {
  status: "ok" | "error" | "empty";
  rows: number;
  /** yyyy-mm-dd of the data (latest dated row where known, else fetch date). */
  dataDate: string | null;
  error?: string;
}

export type SourceMap = Record<SourceKey, SourceResult>;

export interface PortfolioData {
  holdings: LiveHolding[];
  sipp: LiveHolding[];
  isa: LiveHolding[];
  bordier: LiveHolding[];
  watchlist: LiveWatchItem[];
  layers: LiveLayer[];
  scores: LiveScore[];
  scoreLog: LiveScoreLog[];
  monitor: LiveMonitor[];
  disruption: LiveDisruption[];
  performance: LivePerformance[];
  narrativeData: LiveNarrativeData;
  /** NARRATIVE B2 — stamp date for the narrative figures (ISO), null when absent. */
  narrativeStamp: string | null;
  macroState: LiveMacroState;
  macroStateRows: LiveMacroStateRow[];
  macroBanner: LiveMacroBanner | null;
  riskControls: LiveRiskControl[];
  weeklyTriggers: LiveWeeklyTrigger[];
  earningsCalendar: LiveEarningsCalendarItem[];
  transactions: LiveTransaction[];
  jisaHoldings: LiveJisaHolding[];
  jisaTotals: LiveJisaTotals;
  cashSipp: number;
  cashIsa: number;
  cashTotal: number;
  /** Canonical HOLDINGS cash block (rows 58–65). */
  cashBlock: CashBlock;
  /** CASH ledger: latest row per account, JISA excluded (R30 reconciliation). */
  cashLedger: { byAccount: Record<string, number>; total: number };
  sources: SourceMap;
  lastUpdated: string | null;
  loading: boolean;
  error: string | null;
  refresh: () => void;
}

export type PortfolioSnapshot = Omit<PortfolioData, "loading" | "error" | "refresh">;

const ALL_SOURCES: SourceKey[] = [
  "holdings", "holdingsCash", "watchlist", "layers", "scores", "scoreLog", "monitor", "disruption",
  "performance", "narrative", "macroState", "earningsCalendar", "cash", "transactions", "jisaHoldings",
];

export function pendingSources(): SourceMap {
  return Object.fromEntries(ALL_SOURCES.map((k) => [k, { status: "empty", rows: 0, dataDate: null }])) as unknown as SourceMap;
}

export const EMPTY_SNAPSHOT: PortfolioSnapshot = {
  holdings: [], sipp: [], isa: [], bordier: [], watchlist: [], layers: [], scores: [], scoreLog: [],
  monitor: [], disruption: [], performance: [], narrativeData: createEmptyNarrativeData(), narrativeStamp: null, macroState: {},
  macroStateRows: [], macroBanner: null, riskControls: [], weeklyTriggers: [], earningsCalendar: [],
  transactions: [], jisaHoldings: [],
  jisaTotals: { Bear: { mv: 0, cash: 0, portfolio: 0 }, Alfie: { mv: 0, cash: 0, portfolio: 0 }, Edie: { mv: 0, cash: 0, portfolio: 0 } },
  cashSipp: 0, cashIsa: 0, cashTotal: 0, cashBlock: EMPTY_CASH_BLOCK, cashLedger: { byAccount: {}, total: 0 }, sources: pendingSources(), lastUpdated: null,
};

function isoToday() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Fetch every sheet once. Never throws: each source reports ok / error / empty. */
export async function fetchPortfolio(): Promise<PortfolioSnapshot> {
  const sources = pendingSources();
  let batch: SheetBatch | null = null;
  let fetchError = "Sheet response unavailable";
  try {
    const response = await ownerFunctionResponse("sheet-read", { keys: [...Object.values(SOURCE_KEYS), "PRICES"] });
    if (!response.ok) throw await responseError(response);
    batch = await response.json() as SheetBatch;
  } catch (e) { fetchError = e instanceof Error ? e.message : "Sheet fetch failed"; }
  const stamp = batch?.ranges.PRICES?.values.flat().map(parseSheetDate).find(v => /^\d{4}-\d{2}-\d{2}/.test(v));
  const today = stamp?.slice(0, 10) ?? batch?.fetched_at?.slice(0, 10) ?? isoToday();
  const read = (source: SourceKey, grid = false): any[] => {
    const key = SOURCE_KEYS[source];
    const range = batch?.ranges[key];
    const error = batch?.errors[key];
    if (!range || error) { sources[source] = { status: "error", rows: 0, dataDate: null, error: error ?? fetchError }; return []; }
    try {
      const rows = grid ? sheetGrid(range) : sheetObjectRows(key, range);
      const populated = rows.some(r => Object.values(r).some(v => v !== null && v !== undefined && String(v).trim() !== ""));
      sources[source] = { status: populated ? "ok" : "empty", rows: rows.length, dataDate: populated ? today : null };
      return rows;
    } catch { sources[source] = { status: "error", rows: 0, dataDate: null, error: "Invalid sheet range" }; return []; }
  };
  const holdingsRaw = read("holdings"), holdingsCashGrid = read("holdingsCash", true), watchlistRaw = read("watchlist"), layersRaw = read("layers"), scoresRaw = read("scores"), scoreLogRaw = read("scoreLog"), monitorRaw = read("monitor"), disruptionRaw = read("disruption"), performanceRaw = read("performance"), narrativeGrid = read("narrative", true), macroStateGrid = read("macroState", true), earningsCalendarRaw = read("earningsCalendar"), cashGrid = read("cash", true), transactionsRaw = read("transactions"), jisaHoldingsRaw = read("jisaHoldings", true);

  const allHoldings = parseHoldings(holdingsRaw);
  const sipp = allHoldings.filter((h) => h.account.toUpperCase() === "SIPP");
  const isa = allHoldings.filter((h) => h.account.toUpperCase() === "ISA");
  const bordier = allHoldings.filter((h) => h.account.toUpperCase().replace(/[^A-Z]/g, "") === "BORDIERGIA");
  const narrativeData = parseNarrativeData(narrativeGrid);
  const macroState = parseMacroState(macroStateGrid);
  const macroStateRows = parseMacroStateRows(macroState);
  const jisaParsed = parseJisaHoldings(jisaHoldingsRaw);

  // HOLDINGS cash block is canonical for AUM / cash / DP.
  const cashBlock = parseHoldingsCashBlock(holdingsCashGrid);
  if (sources.holdingsCash.status === "ok" && cashBlock.aum === null) {
    sources.holdingsCash = { status: "error", rows: 0, dataDate: null, error: "Cash block (rows 58–65) not found" };
  }

  // CASH sheet is a ledger (A date, B account, C balance): latest row per account, JISA excluded.
  const ledger = parseCashLedger(cashGrid as unknown[][]);
  const transactions = parseTransactions(transactionsRaw);
  if (sources.transactions.status === "ok") {
    const latest = transactions.reduce((m, t) => (t.date && t.date > m ? t.date : m), "");
    if (latest) sources.transactions.dataDate = latest.slice(0, 10);
  }
  if (sources.cash.status === "ok") {
    const dates = (cashGrid as unknown[][]).map((r) => parseSheetDate(r?.[0])).filter((d) => /^\d{4}-\d{2}-\d{2}/.test(d)).sort();
    if (dates.length) sources.cash.dataDate = String(dates[dates.length - 1]).slice(0, 10);
  }

  const watchlist = parseWatchlist(watchlistRaw);
  if (import.meta.env.DEV) {
    (window as any).__watchlistDebug = { ...((window as any).__watchlistDebug ?? {}), parsed: watchlist, parsedAt: new Date().toISOString() };
  }

  return {
    holdings: allHoldings, sipp, isa, bordier, watchlist,
    layers: parseLayers(layersRaw),
    scores: parseScores(scoresRaw),
    scoreLog: parseScoreLog(scoreLogRaw),
    monitor: parseMonitor(monitorRaw),
    disruption: parseDisruption(disruptionRaw),
    performance: parsePerformance(performanceRaw),
    narrativeData, macroState, macroStateRows,
    narrativeStamp: /^\d{4}-\d{2}-\d{2}/.test(parseSheetDate(narrativeGrid?.[1]?.[1])) ? parseSheetDate(narrativeGrid[1][1]).slice(0, 10) : null,
    macroBanner: parseMacroBanner(macroState, narrativeData),
    riskControls: parseRiskControls(macroState),
    weeklyTriggers: parseWeeklyTriggers(macroStateRows),
    earningsCalendar: parseEarningsCalendar(earningsCalendarRaw),
    transactions,
    jisaHoldings: jisaParsed.holdings,
    jisaTotals: jisaParsed.totals,
    cashSipp: cashBlock.cashBySleeve.SIPP ?? ledger.byAccount["SIPP"] ?? 0,
    cashIsa: cashBlock.cashBySleeve.ISA ?? ledger.byAccount["ISA"] ?? 0,
    cashTotal: cashBlock.cashTotal ?? ledger.total,
    cashBlock,
    cashLedger: ledger,
    sources,
    lastUpdated: batch?.fetched_at ?? null,
  };
}
