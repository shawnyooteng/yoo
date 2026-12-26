// 金融日报看板 actions.
//
// Data sources (all probed live at build time, see DATA-PLAN.md):
// - 新浪财经 hq.sinajs.cn: 美股指数、伦敦金/COMEX金/沪金、伦敦银/COMEX银/沪银连续/
//   上海银Ag(T+D)、A股/港股指数、原油、汇率 (GBK)；金银比=伦敦金÷伦敦银计算值
// - 全站顺序固定：美股 → 黄金 → 美债（国债与利率）→ 白银 → 其他（加密货币/A股/港股/其他市场）
// - 日K历史 (近90个交易日, 点击卡片看走势): 新浪 A股/美股/全球期货 K线、
//   腾讯港股 K线、FRED VIXCLS/DEXCHUS、加密货币 history
// - 长周期 (getLongHistory, 点开详情时按需抓取): 日线/月线回溯开盘/上市
//   以来，分时/小时取数据源可得最长。A股/港股腾讯日K 5年分页 (上证自
//   1990-12-19、恒指自 1989-01-02) + 腾讯月K，小时/分时新浪 60/5分钟K
//   datalen=1900，港股分时腾讯近5日分钟线；美股/全球期货新浪全历史日K
//   聚合月线，美股分钟/小时K 1023 根；VIX/美元人民币 FRED 全历史聚合；
//   加密 Coinbase 日线分页 (BTC 回溯 2015-07) 聚合月线 + 小时线近1年 +
//   5分钟线近5日。沪金/美元指数无可靠长周期来源，保持无图并注明。
// - 小时图/一日分时: 新浪 A股/美股 60分钟K 与美股5分钟K、腾讯 A股/港股分钟线、
//   新浪全球期货分时、加密货币 30分钟K聚合与近24小时分钟线
//   (VIX/沪金/美元指数无可靠小时/分时线；美元人民币用腾讯外汇分钟线)
// - ctx.tool.finance_ticker: BTC / ETH / SOL
// - FRED fredgraph.csv: 美债 3个月/2年/5年/10年/30年收益率
// - ctx.tool.web_search + ctx.inference.complete: 重大事件、信号、中国10年期国债、一句话总览
// - 重大资金入场/撤出 (fundFlows, 每模块主力资金走向): 东方财富 push2delay
//   A股主力净流入分时累计 (大单+超大单)、东财数据中心港股通南向净买入日度、
//   CFTC COT 非商业净持仓周变化 (美股/黄金/美债/白银/原油/美元指数, 按合约乘数
//   与现价折算)、DefiLlama 美元稳定币总市值增减 (加密链上美元资金)。
//   refreshFundFlows 轻量刷新 (每小时整点 cron + 整点 refreshDaily 同步
//   抓取, 页面打开时只取本小时那份), 合并进当日快照; 取不到的模块
//   如实标注暂无可靠数据, 不估算冒充。
//
// A refresh assembles one payload and stores it as that day's snapshot via
// refreshData, so a failed fetch keeps the previous issue on screen.

import {
  defineAction,
  refreshData,
  refreshStatus,
  refreshStatusSchema,
  z,
  type ActionsModule,
  type Ctx,
} from "@hatch/space-sdk";
import { desc, eq, lt } from "drizzle-orm";
import * as schema from "./schema";

const REFRESH_KEY = "daily";
const TZ = "Asia/Shanghai";

// ---------- payload shape (shared with the client through ApiResponse) ----------

const quoteSchema = z.object({
  key: z.string(),
  name: z.string(),
  price: z.number().nullable(),
  change: z.number().nullable(),
  changePct: z.number().nullable(),
  unit: z.string(),
  /** The quote's own data date/time label, e.g. "12月24日收盘". Null when unknown. */
  asOf: z.string().nullable(),
  /** Extra line, e.g. 成交额. */
  extra: z.string().nullable(),
  spark: z.array(z.number()),
  /** 近90个交易日 [日期, 收盘价]，点击卡片看走势图用。旧期快照无此字段。 */
  history: z.array(z.tuple([z.string(), z.number()])).default([]),
  /** 历史曲线来源标注，如「新浪财经日K」。 */
  historySource: z.string().nullable().default(null),
  /** 小时线 ["YYYY-MM-DD HH:mm", 收盘价]（市场本地时间）。旧期快照无此字段。 */
  hourly: z.array(z.tuple([z.string(), z.number()])).default([]),
  /** 小时线来源标注，如「新浪财经60分钟K」。 */
  hourlySource: z.string().nullable().default(null),
  /** 一日分时 ["YYYY-MM-DD HH:mm", 价格]（最近交易日/时段，市场本地时间）。 */
  intraday: z.array(z.tuple([z.string(), z.number()])).default([]),
  /** 分时来源标注，如「腾讯行情分时（最近交易日）」。 */
  intradaySource: z.string().nullable().default(null),
  /** 行情来源标注，如「新浪财经」。 */
  source: z.string().default(""),
});
export type Quote = z.infer<typeof quoteSchema>;

const bondPointSchema = z.object({
  tenor: z.string(),
  years: z.number(),
  yieldPct: z.number().nullable(),
  /** Change vs previous observation, in basis points. */
  bpChange: z.number().nullable(),
  asOf: z.string().nullable(),
});

/**
 * One module's major-fund-flow reading （主力资金走向）. netAmount is in
 * 亿元 of `currency`, positive = funds entering （净流入/净增持/增发）.
 * kind decides the wording: netflow = real net buying, position = CFTC
 * speculative net-position change (weekly, converted at current price),
 * stablecoin = USD stablecoin supply change. netAmount null means no
 * reliable figure this round; `note` then says so honestly.
 */
const fundFlowItemSchema = z.object({
  module: z.enum(["us", "gold", "bonds", "silver", "crypto", "aShares", "hk", "others"]),
  key: z.string(),
  label: z.string(),
  kind: z.enum(["netflow", "position", "stablecoin"]),
  netAmount: z.number().nullable(),
  currency: z.enum(["CNY", "HKD", "USD"]),
  periodLabel: z.string(),
  asOf: z.string().nullable(),
  detail: z.string().nullable(),
  caliber: z.string(),
  source: z.string(),
  /** Trend sparkline points [label, value in 亿元]; meaning in trendLabel. */
  trend: z.array(z.tuple([z.string(), z.number()])),
  trendLabel: z.string(),
  level: z.enum(["major", "notable", "normal", "none"]),
  note: z.string().nullable(),
  fetchedAt: z.string(),
});
export type FundFlowItem = z.infer<typeof fundFlowItemSchema>;

const fundFlowsSchema = z.object({
  fetchedAt: z.string().nullable(),
  items: z.array(fundFlowItemSchema),
});
export type FundFlows = z.infer<typeof fundFlowsSchema>;

/**
 * 昨日金融总结：由上一期日报的真实存储数据确定性生成（主要市场涨跌、
 * 重大事件、资金流向、关键信号），不经模型改写，数字与上一期一致。
 */
const prevDaySummarySchema = z.object({
  dateKey: z.string(),
  markets: z.array(
    z.object({
      label: z.string(),
      detail: z.string(),
      pct: z.number().nullable(),
    }),
  ),
  events: z.array(
    z.object({ title: z.string(), sourceName: z.string().nullable() }),
  ),
  flows: z.array(
    z.object({
      label: z.string(),
      detail: z.string(),
      up: z.boolean().nullable(),
    }),
  ),
  signals: z.array(z.string()),
});
export type PrevDaySummary = z.infer<typeof prevDaySummarySchema>;

/**
 * 全站固定顺序：美股 → 黄金 → 美债 → 白银 → 其他（加密货币/A股/港股/
 * 其他市场）。事件/信号按文本命中的类别稳定排序，同类保持原顺序。
 * 注意「美国国债」不能被美股类截走，故美股类只认美国股市/经济等说法，
 * 美债单独成类排在黄金之后、白银之前。
 */
const CATEGORY_PATTERNS: Array<[number, RegExp]> = [
  [0, /美股|标普|纳斯达克|纳指|道琼斯|道指|美联储|鲍威尔|华尔街|罗素|VIX|美国股市|美国经济|美国通胀|Fed|S&P|非农|CPI|PCE/i],
  [1, /黄金|金价|伦敦金|沪金/],
  [2, /美债|国债|收益率|债市|利率决议/],
  [3, /白银|银价|伦敦银|沪银|金银比/],
  [4, /比特币|以太坊|加密货币|稳定币|BTC|ETH/i],
  [5, /A股|上证|深证|创业板|沪深300|科创|北证/],
  [6, /港股|恒生|南向/],
  [7, /美元指数|原油|油价|汇率/],
];
function categoryRank(text: string): number {
  // 按文本中最先提到的类别归类：白银信号里提到黄金、黄金信号里提到
  // 美债，都不应改变它本身的类别；同位置命中时按固定顺序优先。
  let bestRank = 7;
  let bestIndex = Number.POSITIVE_INFINITY;
  for (const [rank, pattern] of CATEGORY_PATTERNS) {
    const m = pattern.exec(text);
    if (m && m.index < bestIndex) {
      bestIndex = m.index;
      bestRank = rank;
    }
  }
  return bestRank;
}
function orderedByCategory<T>(items: T[], text: (item: T) => string): T[] {
  return items
    .map((item, i) => ({ item, i, s: categoryRank(text(item)) }))
    .sort((a, b) => a.s - b.s || a.i - b.i)
    .map((x) => x.item);
}

function summarizePrevDay(prev: DailyPayload): PrevDaySummary {
  const quoteLine = (q: Quote | undefined) =>
    q && q.price !== null
      ? `${q.name} ${fmtNum(q.price)}${q.unit}${
          q.changePct !== null
            ? `（${q.changePct >= 0 ? "+" : ""}${q.changePct.toFixed(2)}%）`
            : ""
        }`
      : null;
  const group = (
    label: string,
    quotes: Quote[],
    keys: string[],
  ): PrevDaySummary["markets"][number] | null => {
    const picked = keys
      .map((k) => quotes.find((q) => q.key === k))
      .filter((q): q is Quote => q !== undefined);
    const lines = picked.map(quoteLine).filter(Boolean);
    if (lines.length === 0) return null;
    const asOfDate = picked[0]?.asOf?.match(
      /^\d{4}-(\d{2})-(\d{2})(?: (\d{2}):\d{2})?/,
    );
    return {
      label,
      detail:
        lines.join(" · ") +
        (asOfDate
          ? asOfDate[3] !== undefined && Number(asOfDate[3]) < 12
              ? `（北京时间${Number(asOfDate[1])}月${Number(asOfDate[2])}日凌晨收盘）`
              : `（数据 ${Number(asOfDate[1])}月${Number(asOfDate[2])}日）`
          : ""),
      pct: picked[0]?.changePct ?? null,
    };
  };
  // 固定顺序：美股 → 黄金 → 美债 → 白银 → 加密货币 → A股 → 港股。
  const markets: PrevDaySummary["markets"] = [];
  const usQuotes =
    prev.us.length > 0
      ? prev.us
      : prev.others.filter((q) =>
          ["gb_inx", "gb_dji", "gb_ixic"].includes(q.key),
        );
  const us = group("美股", usQuotes, ["gb_inx", "gb_ixic", "gb_dji"]);
  if (us) markets.push(us);
  const gold = group("黄金", prev.gold, ["hf_XAU"]);
  if (gold) markets.push(gold);
  const us10y = prev.bonds.us.find((b) => b.tenor === "10年期");
  const bondParts = [
    us10y?.yieldPct != null
      ? `美债10年期收益率 ${us10y.yieldPct.toFixed(2)}%${
          us10y.bpChange !== null
            ? `（${us10y.bpChange >= 0 ? "+" : ""}${us10y.bpChange}bp）`
            : ""
        }`
      : null,
    prev.bonds.cn10y
      ? `中国10年期国债收益率 ${prev.bonds.cn10y.yieldPct.toFixed(2)}%`
      : null,
  ].filter(Boolean);
  if (bondParts.length > 0) {
    markets.push({
      label: "美债与利率",
      detail:
        bondParts.join(" · ") +
        (us10y?.asOf ? `（美债数据 ${us10y.asOf.slice(5).replace("-", "月")}日）` : ""),
      pct: null,
    });
  }
  const silver = group("白银", prev.silver, ["hf_XAG", "gs_ratio"]);
  if (silver) markets.push(silver);
  const crypto = group("加密货币", prev.crypto, prev.crypto.slice(0, 2).map((q) => q.key));
  if (crypto) markets.push(crypto);
  const a = group("A股", prev.aShares, [
    "s_sh000001",
    "s_sz399001",
    "s_sz399006",
    "s_sh000300",
  ]);
  if (a) markets.push(a);
  const hk = group("港股", prev.hk, ["rt_hkHSI", "rt_hkHSTECH"]);
  if (hk) markets.push(hk);

  const flowWord = (i: FundFlowItem) =>
    i.netAmount === null
      ? "暂无数据"
      : i.kind === "netflow"
        ? i.netAmount >= 0
          ? "净流入"
          : "净流出"
        : i.kind === "position"
          ? i.netAmount >= 0
            ? "机构净增持"
            : "机构净减持"
          : i.netAmount >= 0
            ? "资金入场（增发）"
            : "资金撤出（赎回）";
  const flowAmount = (i: FundFlowItem) => {
    if (i.netAmount === null) return "";
    const cur =
      i.currency === "CNY" ? "亿元" : i.currency === "HKD" ? "亿港元" : "亿美元";
    const v = Math.abs(i.netAmount);
    return v >= 10_000
      ? `${(v / 10_000).toFixed(2)} 万亿${cur.slice(1)}`
      : `${v.toFixed(1)} ${cur}`;
  };
  const flowModuleRank: Record<FundFlowItem["module"], number> = {
    us: 0, gold: 1, bonds: 2, silver: 3, crypto: 4, aShares: 5, hk: 6, others: 7,
  };
  const flowItems = prev.fundFlows.items
    .filter((i) => i.netAmount !== null)
    .sort((x, y) => flowModuleRank[x.module] - flowModuleRank[y.module]);
  const flows: PrevDaySummary["flows"] =
    flowItems.length > 0
      ? flowItems.map((i) => ({
          label: i.label,
          detail: `${flowWord(i)} ${flowAmount(i)}（${i.periodLabel}${i.asOf ? `，数据 ${i.asOf}` : ""}）`,
          up: i.netAmount === null ? null : i.netAmount >= 0,
        }))
      : [
          {
            label: "资金流向",
            detail: "该期未记录资金流向数据。",
            up: null,
          },
        ];

  return {
    dateKey: prev.dateKey,
    markets,
    events: orderedByCategory(prev.events, (e) => `${e.title} ${e.detail}`)
      .slice(0, 5)
      .map((e) => ({ title: e.title, sourceName: e.sourceName })),
    flows,
    signals: orderedByCategory(prev.signals, (x) => x).slice(0, 4),
  };
}

async function loadPrevIssue(
  ctx: Ctx,
  dateKey: string,
): Promise<DailyPayload | null> {
  try {
    const db = ctx.db<typeof schema>();
    const [row] = await db
      .select()
      .from(schema.snapshots)
      .where(lt(schema.snapshots.dateKey, dateKey))
      .orderBy(desc(schema.snapshots.dateKey))
      .limit(1);
    if (!row) return null;
    const parsed = payloadSchema.safeParse(JSON.parse(row.payload));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const payloadSchema = z.object({
  dateKey: z.string(),
  fetchedAt: z.string(),
  summary: z.string(),
  events: z.array(
    z.object({
      title: z.string(),
      detail: z.string(),
      sourceName: z.string().nullable(),
      sourceUrl: z.string().nullable(),
    }),
  ),
  signals: z.array(z.string()),
  watchNext: z.string(),
  aShares: z.array(quoteSchema),
  hk: z.array(quoteSchema),
  // 美股指数; default keeps pre-2026-12-26 snapshots (US quotes lived in
  // `others`) parseable for the archive.
  us: z.array(quoteSchema).default([]),
  crypto: z.array(quoteSchema),
  gold: z.array(quoteSchema),
  // 白银模块（2026-12-26 新增）；旧期快照无此字段，默认空数组。
  silver: z.array(quoteSchema).default([]),
  others: z.array(quoteSchema),
  bonds: z.object({
    us: z.array(bondPointSchema),
    cn10y: z
      .object({
        yieldPct: z.number(),
        asOf: z.string().nullable(),
        note: z.string().nullable(),
        sourceUrl: z.string().nullable(),
      })
      .nullable(),
  }),
  /** Per-source notes when a source degraded, shown honestly in the footer. */
  notes: z.array(z.string()),
  /**
   * True only when this snapshot was written by code that fetches the
   * intraday/hourly curves AND every A-share quote actually carries both.
   * Snapshots from before those curves existed default to false, so the
   * client auto-refreshes on open instead of showing a detail view with
   * the 分时/小时 tabs missing until the next hourly run.
   */
  curvesReady: z.boolean().default(false),
  /** 每模块主力资金走向 + 重大资金异动；旧期快照无此字段。 */
  fundFlows: fundFlowsSchema.default({ fetchedAt: null, items: [] }),
  /** 昨日（上一期）金融总结；旧期快照无此字段，客户端可由上一期派生。 */
  prevDaySummary: prevDaySummarySchema.nullable().default(null),
});
export type DailyPayload = z.infer<typeof payloadSchema>;

export const Actions = {
  getDaily: defineAction({
    description:
      "Returns the latest daily finance brief (or a past issue by date), the list of available issue dates, and refresh status.",
    request: z.object({
      date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional(),
    }),
    response: z.object({
      snapshot: z
        .object({
          dateKey: z.string(),
          updatedAt: z.string(),
          payload: payloadSchema,
        })
        .nullable(),
      dates: z.array(z.string()),
      todayKey: z.string(),
      status: refreshStatusSchema,
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select({ dateKey: schema.snapshots.dateKey })
        .from(schema.snapshots)
        .orderBy(desc(schema.snapshots.dateKey))
        .limit(90);
      const dates = rows.map((r) => r.dateKey);
      const wanted = args.date ?? dates[0];
      let snapshot = null;
      if (wanted) {
        const [row] = await db
          .select()
          .from(schema.snapshots)
          .where(eq(schema.snapshots.dateKey, wanted))
          .limit(1);
        if (row) {
          const parsed = payloadSchema.safeParse(JSON.parse(row.payload));
          if (parsed.success) {
            snapshot = {
              dateKey: row.dateKey,
              updatedAt: row.updatedAt.toISOString(),
              payload: parsed.data,
            };
          }
        }
      }
      return {
        snapshot,
        dates,
        todayKey: shanghaiDateKey(new Date()),
        status: await refreshStatus(ctx, REFRESH_KEY),
      };
    },
  }),

  refreshDaily: defineAction({
    description:
      "Fetches the latest data in fixed order — US stocks, gold, US Treasury bonds, silver, then crypto, A-shares, Hong Kong and other markets — plus major market events, and saves today's issue of the finance daily; fetches at most once per hour, on the hour.",
    request: z.object({}),
    response: z.object({ status: refreshStatusSchema }),
    async handler(ctx) {
      const status = await refreshDaily(ctx);
      ctx.invalidateQueries();
      return { status };
    },
  }),

  refreshFundFlows: defineAction({
    description:
      "Returns the latest major fund inflows/outflows for every module (A-share main-force net flow, southbound net buying, CFTC speculative positioning, stablecoin supply change), merging them into today's issue; fetches at most once per hour, on the hour.",
    request: z.object({}),
    response: z.object({ fundFlows: fundFlowsSchema }),
    async handler(ctx) {
      const fundFlows = await refreshFundFlows(ctx);
      ctx.invalidateQueries();
      return { fundFlows };
    },
  }),

  getLongHistory: defineAction({
    description:
      "Fetches one instrument's long-range history on demand: daily and monthly closes back to inception (or the start of the source series), plus the longest intraday minute and hourly series the source offers.",
    request: z.object({ key: z.string().min(1).max(32) }),
    response: z.object({
      daily: z.array(z.tuple([z.string(), z.number()])),
      dailySource: z.string().nullable(),
      monthly: z.array(z.tuple([z.string(), z.number()])),
      monthlySource: z.string().nullable(),
      minute: z.array(z.tuple([z.string(), z.number()])),
      minuteSource: z.string().nullable(),
      hourly: z.array(z.tuple([z.string(), z.number()])),
      hourlySource: z.string().nullable(),
      note: z.string().nullable(),
    }),
    async handler(_ctx, args) {
      return fetchLongHistory(args.key, shanghaiDateKey(new Date()));
    },
  }),
} satisfies ActionsModule;

// ---------- refresh orchestration ----------

async function refreshDaily(ctx: Ctx) {
  // 全看板统一每小时整点更新一次，没有手动立即刷新：本小时的整点
  // 更新已落库时直接返回现有状态，不重复抓源。整点 cron、页面整点
  // 同步或本小时第一次调用（补跑错过的整点）才真正抓取。
  // Asia/Shanghai is UTC+8 with no DST, so Shanghai hour boundaries
  // fall on UTC hour boundaries.
  const hourStart = Math.floor(Date.now() / 3_600_000) * 3_600_000;
  const today = await loadSnapshot(ctx, shanghaiDateKey(new Date()));
  // 白银模块上线前的当日快照没有 silver 数据：允许补抓一次补齐，
  // 之后恢复整点门控（补抓后 silver 非空，不会循环）。
  if (
    today &&
    today.silver.length > 0 &&
    new Date(today.fetchedAt).getTime() >= hourStart
  ) {
    return refreshStatus(ctx, REFRESH_KEY);
  }
  const db = ctx.db<typeof schema>();
  return refreshData(ctx, REFRESH_KEY, {
    label: "金融日报数据",
    timeoutMs: 240_000,
    fetch: (signal) => buildPayload(ctx, signal),
    isEmpty: (p) =>
      p.us.length + p.gold.length + p.silver.length + p.crypto.length + p.aShares.length + p.hk.length === 0,
    save: async (payload) => {
      await db
        .insert(schema.snapshots)
        .values({
          dateKey: payload.dateKey,
          payload: JSON.stringify(payload),
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: schema.snapshots.dateKey,
          set: { payload: JSON.stringify(payload), updatedAt: new Date() },
        });
    },
  });
}

async function buildPayload(ctx: Ctx, signal: AbortSignal): Promise<DailyPayload> {
  const dateKey = shanghaiDateKey(new Date());
  const notes: string[] = [];
  // Same-day previous issue: a degraded refresh must never overwrite good
  // data with empty sections. Yesterday's quotes are never carried into
  // today — only same-day data is reused, and the reuse is noted.
  const prev = await loadSnapshot(ctx, dateKey);
  const prevIssue = await loadPrevIssue(ctx, dateKey);

  const [sina, histories, series, cryptoRaw, bondsRaw] = await Promise.all([
    fetchSina(signal).catch((e: unknown) => {
      notes.push(`新浪行情暂不可用：${errText(e)}`);
      return null;
    }),
    fetchHistories(dateKey, signal).catch(
      () => new Map<string, HistorySeries>(),
    ),
    fetchIntradayHourly(dateKey, signal).catch(() => ({
      hourly: new Map<string, HistorySeries>(),
      intraday: new Map<string, HistorySeries>(),
    })),
    fetchCrypto(ctx).catch((e: unknown) => {
      notes.push(`加密货币行情暂不可用：${errText(e)}`);
      return [] as Quote[];
    }),
    fetchUsBonds(dateKey, signal).catch((e: unknown) => {
      notes.push(`美债收益率暂不可用：${errText(e)}`);
      return [] as z.infer<typeof bondPointSchema>[];
    }),
  ]);
  signal.throwIfAborted();
  const fetchedAt = new Date();

  const clean = (qs: Quote[]) => qs.map((q) => sanitizeQuote(q, dateKey));
  // Attach the ~90-day daily-close history (trend chart) to each quote.
  // When the quote's own data date is newer than the last history point
  // (history source lagging, e.g. FRED), append the current price on that
  // date; when it is the same day, the live price replaces that close so
  // the curve always ends at the card price.
  const attachHistory = (qs: Quote[]): Quote[] =>
    qs.map((q) => {
      const h = histories.get(q.key);
      if (!h || h.points.length < 2) return q;
      let points = h.points;
      const asOfDate = q.asOf?.match(/^\d{4}-\d{2}-\d{2}/)?.[0];
      const last = points[points.length - 1];
      if (q.price !== null && asOfDate && last) {
        if (last[0] === asOfDate) {
          points = [...points.slice(0, -1), [asOfDate, q.price]];
        } else if (asOfDate > last[0] && asOfDate <= dateKey) {
          points = [...points, [asOfDate, q.price]];
        }
      }
      const trimmed = points.slice(-90);
      return {
        ...q,
        history: trimmed,
        historySource: h.source,
        spark: trimmed.slice(-30).map((p) => p[1]),
      };
    });
  // Attach the hourly （小时图） and intraday （一日分时） series the same way;
  // no live-price append — the last point is whatever the source published.
  const attachHourly = (qs: Quote[]): Quote[] =>
    qs.map((q) => {
      const h = series.hourly.get(q.key);
      const m = series.intraday.get(q.key);
      return {
        ...q,
        ...(h && h.points.length >= 2
          ? { hourly: h.points, hourlySource: h.source }
          : {}),
        ...(m && m.points.length >= 2
          ? { intraday: m.points, intradaySource: m.source }
          : {}),
      };
    });
  let aShares = clean(
    attachHourly(
      attachHistory(
        (sina?.aShares ?? []).map((q) => {
          const points = histories.get(q.key)?.points ?? [];
          const lastPoint = points[points.length - 1];
          // The s_ quote carries no date. The K-line's last day is the
          // quote's data date only when it is today, or its close matches
          // the quote price (market closed since). Otherwise leave it
          // unlabeled rather than guess.
          const asOf =
            lastPoint &&
            (lastPoint[0] === dateKey ||
              (q.price !== null &&
                Math.abs(lastPoint[1] - q.price) / q.price <= 0.001))
              ? lastPoint[0]
              : null;
          return { ...q, asOf };
        }),
      ),
    ),
  );
  let hk = clean(attachHourly(attachHistory(sina?.hk ?? [])));
  let us = clean(attachHourly(attachHistory(sina?.us ?? [])));
  let gold = clean(attachHourly(attachHistory(sina?.gold ?? [])));
  let silver = clean(attachHourly(attachHistory(sina?.silver ?? [])));
  let others = clean(attachHourly(attachHistory(sina?.others ?? [])));
  let crypto = clean(cryptoRaw);
  let bonds = bondsRaw;

  const reused: string[] = [];
  if (prev) {
    const reuse = <T,>(label: string, next: T[], old: T[]): T[] => {
      if (next.length === 0 && old.length > 0) {
        reused.push(label);
        return old;
      }
      return next;
    };
    aShares = reuse("A股", aShares, prev.aShares);
    hk = reuse("港股", hk, prev.hk);
    us = reuse("美股指数", us, prev.us);
    gold = reuse("黄金", gold, prev.gold);
    silver = reuse("白银", silver, prev.silver);
    others = reuse("其他市场", others, prev.others);
    crypto = reuse("加密货币", crypto, prev.crypto);
    if (
      (bonds.length === 0 || bonds.every((b) => b.yieldPct === null)) &&
      prev.bonds.us.some((b) => b.yieldPct !== null)
    ) {
      reused.push("美债收益率");
      bonds = prev.bonds.us;
    }
    if (reused.length > 0) {
      notes.push(
        `${reused.join("、")}本期抓取失败，沿用今日 ${timeLabelCn(prev.fetchedAt)} 的数据。`,
      );
    }
    // A history fetch that failed this round keeps today's earlier curve
    // instead of the trend chart vanishing from the card.
    const reuseHistory = (next: Quote[], old: Quote[]): Quote[] =>
      next.map((q) => {
        const o = old.find((x) => x.key === q.key);
        if (!o) return q;
        let out = q;
        if (out.history.length < 2 && o.history.length >= 2) {
          out = {
            ...out,
            history: o.history,
            historySource: o.historySource,
            spark: o.spark,
          };
        }
        if (out.hourly.length < 2 && o.hourly.length >= 2) {
          out = { ...out, hourly: o.hourly, hourlySource: o.hourlySource };
        }
        if (out.intraday.length < 2 && o.intraday.length >= 2) {
          out = {
            ...out,
            intraday: o.intraday,
            intradaySource: o.intradaySource,
          };
        }
        return out;
      });
    aShares = reuseHistory(aShares, prev.aShares);
    hk = reuseHistory(hk, prev.hk);
    us = reuseHistory(us, prev.us);
    gold = reuseHistory(gold, prev.gold);
    silver = reuseHistory(silver, prev.silver);
    others = reuseHistory(others, prev.others);
    crypto = reuseHistory(crypto, prev.crypto);
  }
  for (const [label, qs] of [
    ["美股指数", us],
    ["黄金", gold],
    ["白银", silver],
    ["加密货币", crypto],
    ["A股", aShares],
    ["港股", hk],
  ] as const) {
    if (qs.length === 0) notes.push(`${label}行情暂未取到，本期留空。`);
  }
  const cryptoAsOf = crypto[0]?.asOf;
  if (
    cryptoAsOf &&
    fetchedAt.getTime() - new Date(cryptoAsOf).getTime() > 3 * 60 * 60 * 1000
  ) {
    notes.push(`加密货币行情数据时间为 ${cryptoAsOf}，可能延迟。`);
  }
  const bondAsOf = bonds.find((b) => b.tenor === "10年期")?.asOf;
  if (bondAsOf && bondAsOf < shiftDate(dateKey, -7)) {
    notes.push(`美债收益率最新数据为 ${bondAsOf}（FRED 发布滞后）。`);
  }

  // Fund flows change once per hour on the hour, like the whole board:
  // if this Shanghai hour already has a reading, reuse it instead of
  // refetching.
  const hourStart = Math.floor(Date.now() / 3_600_000) * 3_600_000;
  const flowsThisHour =
    prev?.fundFlows.fetchedAt &&
    new Date(prev.fundFlows.fetchedAt).getTime() >= hourStart &&
    // 白银资金条上线前的读数没有 silver 项，补抓一次补齐。
    prev.fundFlows.items.some((i) => i.module === "silver")
      ? prev.fundFlows
      : null;
  const [brief, fundFlows] = await Promise.all([
    buildBrief(ctx, {
      dateKey,
      aShares,
      hk,
      us,
      crypto,
      gold,
      silver,
      others,
      usBonds: bonds,
    }).catch((e: unknown) => {
      notes.push(`事件提炼暂不可用：${errText(e)}`);
      return null;
    }),
    flowsThisHour
      ? Promise.resolve(flowsThisHour)
      : fetchFundFlows(
          signal,
          flowPrices({ us, gold, silver, others }),
          prev?.fundFlows.items ?? [],
        ).catch((e: unknown) => {
          notes.push(`资金动向暂不可用：${errText(e)}`);
          return prev?.fundFlows ?? { fetchedAt: null, items: [] };
        }),
  ]);
  if (brief) notes.push(...brief.notes);

  // Brief degradation (search/inference failure or empty events) keeps the
  // same-day previous brief instead of blanking it.
  const keepPrevBrief =
    prev !== null &&
    prev.events.length > 0 &&
    (brief === null || brief.events.length === 0);
  if (keepPrevBrief && brief !== null) {
    notes.push("本期事件整理无结果，沿用今日上一版事件与信号。");
  }
  const cn10y = brief?.cn10y ?? prev?.bonds.cn10y ?? null;
  if (brief?.cn10yDropped && !cn10y) {
    notes.push("中国10年期国债收益率未能与来源材料核对，本期留空。");
  }

  return {
    dateKey,
    fetchedAt: fetchedAt.toISOString(),
    summary: keepPrevBrief
      ? prev.summary
      : (brief?.summary ??
        fallbackSummary(aShares, hk, us, crypto, gold, silver, bonds)),
    events: keepPrevBrief ? prev.events : (brief?.events ?? []),
    signals: keepPrevBrief ? prev.signals : (brief?.signals ?? []),
    watchNext: keepPrevBrief ? prev.watchNext : (brief?.watchNext ?? ""),
    aShares,
    hk,
    us,
    crypto,
    gold,
    silver,
    others,
    bonds: { us: bonds, cn10y },
    fundFlows,
    prevDaySummary: prevIssue
      ? summarizePrevDay(prevIssue)
      : (prev?.prevDaySummary ?? null),
    notes,
    curvesReady:
      aShares.length > 0 &&
      aShares.every((q) => q.hourly.length >= 2 && q.intraday.length >= 2),
  };
}

async function loadSnapshot(
  ctx: Ctx,
  dateKey: string,
): Promise<DailyPayload | null> {
  try {
    const db = ctx.db<typeof schema>();
    const [row] = await db
      .select()
      .from(schema.snapshots)
      .where(eq(schema.snapshots.dateKey, dateKey))
      .limit(1);
    if (!row) return null;
    const parsed = payloadSchema.safeParse(JSON.parse(row.payload));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

// ---------- 重大资金入场/撤出 (fundFlows) ----------

type FlowPrices = {
  spx: number | null;
  ndx: number | null;
  gold: number | null;
  silver: number | null;
  crude: number | null;
  dxy: number | null;
};

function flowPrices(qs: {
  us: Quote[];
  gold: Quote[];
  silver: Quote[];
  others: Quote[];
}): FlowPrices {
  const pick = (arr: Quote[], key: string) =>
    arr.find((q) => q.key === key)?.price ?? null;
  return {
    spx: pick(qs.us, "gb_inx"),
    ndx: pick(qs.us, "gb_ndx"),
    gold: pick(qs.gold, "hf_XAU"),
    silver: pick(qs.silver, "hf_XAG"),
    crude: pick(qs.others, "hf_CL"),
    dxy: pick(qs.others, "DINIW"),
  };
}

/**
 * Hourly refresh behind the fund-flow monitor: an on-the-hour cron (and
 * the hourly refreshDaily) fetches once per hour, and the open page only
 * syncs after the next hour boundary. Within the same Shanghai hour the
 * stored snapshot is returned as-is, so opening the page never triggers
 * an extra fetch; the first caller of a new hour (cron, or the page if
 * the cron has not landed yet) performs that hour's single fetch.
 * There is no manual immediate refresh.
 */
async function refreshFundFlows(ctx: Ctx): Promise<FundFlows> {
  const dateKey = shanghaiDateKey(new Date());
  const prev = await loadSnapshot(ctx, dateKey);
  const prevFlows = prev?.fundFlows ?? { fetchedAt: null, items: [] };
  // Asia/Shanghai is UTC+8 with no DST, so Shanghai hour boundaries fall
  // on UTC hour boundaries.
  const hourStart = Math.floor(Date.now() / 3_600_000) * 3_600_000;
  if (
    prevFlows.fetchedAt &&
    new Date(prevFlows.fetchedAt).getTime() >= hourStart &&
    // 白银资金条上线前的读数没有 silver 项，补抓一次补齐。
    prevFlows.items.some((i) => i.module === "silver")
  ) {
    return prevFlows;
  }
  const fundFlows = await fetchFundFlows(
    AbortSignal.timeout(90_000),
    prev
      ? flowPrices({ us: prev.us, gold: prev.gold, silver: prev.silver, others: prev.others })
      : { spx: null, ndx: null, gold: null, silver: null, crude: null, dxy: null },
    prevFlows.items,
  ).catch(() => prevFlows);
  if (prev && fundFlows.fetchedAt !== prevFlows.fetchedAt) {
    try {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.snapshots)
        .set({
          payload: JSON.stringify({ ...prev, fundFlows }),
          updatedAt: new Date(),
        })
        .where(eq(schema.snapshots.dateKey, dateKey));
    } catch {
      // Merging into the snapshot is best-effort; the live result still
      // reaches the page that asked for it.
    }
  }
  return fundFlows;
}

function flowLevel(
  amount: number | null,
  major: number,
  notable: number,
): FundFlowItem["level"] {
  if (amount === null) return "none";
  const a = Math.abs(amount);
  return a >= major ? "major" : a >= notable ? "notable" : "normal";
}

function unavailableFlow(
  base: Omit<
    FundFlowItem,
    "netAmount" | "asOf" | "detail" | "trend" | "level" | "note" | "fetchedAt"
  >,
  note: string,
): FundFlowItem {
  return {
    ...base,
    netAmount: null,
    asOf: null,
    detail: null,
    trend: [],
    level: "none",
    note,
    fetchedAt: new Date().toISOString(),
  };
}

async function fetchFlowJson(
  url: string,
  signal: AbortSignal,
  headers: Record<string, string> = {},
): Promise<unknown> {
  const res = await fetch(url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36",
      ...headers,
    },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return JSON.parse(await res.text()) as unknown;
}

const EM_HEADERS = { Referer: "https://quote.eastmoney.com/" };

/**
 * Assemble every module's fund-flow reading. Each source fails
 * independently into an honest "暂无可靠数据" item (or today's earlier
 * reading, labeled as such) — never an estimate dressed as a flow.
 * Slow-moving sources (CFTC weekly, stablecoin daily) reuse a fresh
 * previous reading instead of refetching on every minute poll.
 */
async function fetchFundFlows(
  signal: AbortSignal,
  prices: FlowPrices,
  prevItems: FundFlowItem[],
): Promise<FundFlows> {
  const dateKey = shanghaiDateKey(new Date());
  const prevByKey = new Map(prevItems.map((i) => [i.key, i]));
  const freshPrev = (key: string, maxAgeMs: number) => {
    const p = prevByKey.get(key);
    return p &&
      p.netAmount !== null &&
      Date.now() - new Date(p.fetchedAt).getTime() < maxAgeMs
      ? p
      : null;
  };
  const cotKeys = [
    "us-es",
    "us-nq",
    "bonds-ust10",
    "bonds-ust2",
    "gold-cot",
    "silver-cot",
    "others-crude",
    "others-dxy",
  ];
  const cotPrev = cotKeys.map((k) => freshPrev(k, 12 * 60 * 60 * 1000));
  const stablePrev = freshPrev("crypto-stable", 60 * 60 * 1000);

  const [aItem, hkItem, cotItems, cryptoItem] = await Promise.all([
    fetchAShareMainFlow(signal, dateKey),
    fetchSouthboundFlow(signal, dateKey),
    cotPrev.every((p) => p !== null)
      ? Promise.resolve(cotPrev as FundFlowItem[])
      : fetchCotFlows(signal, prices),
    stablePrev
      ? Promise.resolve(stablePrev)
      : fetchStablecoinFlow(signal, dateKey),
  ]);

  const items = [aItem, hkItem, ...cotItems, cryptoItem].map((item) => {
    if (item.netAmount !== null) return item;
    const p = prevByKey.get(item.key);
    if (p && p.netAmount !== null) {
      return {
        ...p,
        note: `本轮抓取失败，显示今日 ${timeLabelCn(p.fetchedAt)} 的数据。`,
      };
    }
    return item;
  });
  // 固定顺序：美股 → 黄金 → 美债 → 白银 → 加密货币 → A股 → 港股 → 其他。
  const order: Record<FundFlowItem["module"], number> = {
    us: 0,
    gold: 1,
    bonds: 2,
    silver: 3,
    crypto: 4,
    aShares: 5,
    hk: 6,
    others: 7,
  };
  items.sort((x, y) => order[x.module] - order[y.module]);
  return { fetchedAt: new Date().toISOString(), items };
}

const emFflowSchema = z.object({
  data: z
    .object({ klines: z.array(z.string()).default([]) })
    .nullable()
    .optional(),
});

/** 东方财富主力净流入分时累计（大单+超大单），上证+深市合计。 */
async function fetchAShareMainFlow(
  signal: AbortSignal,
  dateKey: string,
): Promise<FundFlowItem> {
  const base = {
    module: "aShares" as const,
    key: "a-main",
    label: "两市主力资金",
    kind: "netflow" as const,
    currency: "CNY" as const,
    periodLabel: "交易日累计",
    caliber:
      "主力=大单+超大单净额（东方财富分单口径），上证+深市合计，分时累计，本看板每小时整点抓取一次（延迟行情源）。这是数据商按单笔成交金额划分估算的，非交易所官方数据，拆单会影响统计，仅供方向参考。北向资金净买入自2024年8月起不再日度披露，不在此估算。与新闻报道的主力资金数字可能因统计范围与分单阈值不同而有差异，本看板以东方财富上证+深市大单+超大单口径为准。",
    source: "东方财富资金流向",
    trendLabel: "当日分时累计净额（亿元）",
  };
  try {
    const series = await Promise.all(
      [
        ["1.000001", "上证"],
        ["0.399001", "深市"],
      ].map(async ([secid, name]) => ({
        name: name ?? "",
        points: await fetchEmFflowMinute(signal, secid ?? ""),
      })),
    );
    const byTime = new Map<string, number>();
    for (const s of series) {
      for (const [t, v] of s.points) byTime.set(t, (byTime.get(t) ?? 0) + v);
    }
    const times = [...byTime.keys()].sort();
    const lastTime = times[times.length - 1];
    if (!lastTime || times.length < 2) throw new Error("主力资金分时为空");
    if (lastTime.slice(0, 10) > dateKey) throw new Error("主力资金日期异常");
    const netYi = (byTime.get(lastTime) ?? 0) / 1e8;
    if (!Number.isFinite(netYi) || Math.abs(netYi) > 5000) {
      throw new Error("主力资金数值异常");
    }
    const step = Math.max(1, Math.ceil(times.length / 90));
    const trend: Array<[string, number]> = times
      .filter((_, i) => i % step === 0 || i === times.length - 1)
      .map((t) => [t.slice(11), round2((byTime.get(t) ?? 0) / 1e8)]);
    const detail = series
      .map((s) => {
        const last = s.points[s.points.length - 1]?.[1] ?? 0;
        const yi = last / 1e8;
        return `${s.name}主力净${yi >= 0 ? "流入" : "流出"} ${Math.abs(yi).toFixed(1)} 亿元`;
      })
      .join(" · ");
    return {
      ...base,
      periodLabel:
        lastTime.slice(0, 10) === dateKey ? "今日累计" : "最近交易日累计",
      netAmount: round2(netYi),
      asOf: lastTime,
      detail,
      trend,
      level: flowLevel(netYi, 300, 150),
      note: null,
      fetchedAt: new Date().toISOString(),
    };
  } catch (e) {
    return unavailableFlow(
      base,
      `暂无可靠主力资金数据：东方财富资金流向本轮抓取失败（${errText(e)}），不估算。`,
    );
  }
}

async function fetchEmFflowMinute(
  signal: AbortSignal,
  secid: string,
): Promise<Array<[string, number]>> {
  let lastErr: unknown = new Error("无可用主机");
  for (const host of ["push2delay", "82.push2", "push2"]) {
    try {
      const raw = await fetchFlowJson(
        `https://${host}.eastmoney.com/api/qt/stock/fflow/kline/get?fields1=f1,f2,f3,f7&fields2=f51,f52,f53,f54,f55,f56&klt=1&lmt=0&secid=${secid}`,
        signal,
        EM_HEADERS,
      );
      const parsed = emFflowSchema.safeParse(raw);
      const klines = parsed.success ? (parsed.data.data?.klines ?? []) : [];
      const points: Array<[string, number]> = [];
      for (const line of klines) {
        const [t, main] = line.split(",");
        const v = num(main);
        if (t && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(t) && v !== null) {
          points.push([t, v]);
        }
      }
      if (points.length >= 2) return points;
      lastErr = new Error(`${host} 返回为空`);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(errText(lastErr));
}

const mutualDealSchema = z.object({
  result: z
    .object({
      data: z.array(
        z.object({
          TRADE_DATE: z.string(),
          NET_DEAL_AMT: z.number().nullable(),
        }),
      ),
    })
    .nullable()
    .optional(),
});

/** 港股通南向资金净买入（沪+深），日度。NET_DEAL_AMT 单位为百万港元。 */
async function fetchSouthboundFlow(
  signal: AbortSignal,
  dateKey: string,
): Promise<FundFlowItem> {
  const base = {
    module: "hk" as const,
    key: "hk-south",
    label: "南向资金（港股通）",
    kind: "netflow" as const,
    currency: "HKD" as const,
    periodLabel: "最近交易日",
    caliber:
      "港股通（沪+深）南向资金净买入额，日度披露、收盘后更新；盘中无可靠公开净买入数据，不估算。",
    source: "东方财富数据中心（港股通）",
    trendLabel: "近20个交易日每日净买入（亿港元）",
  };
  try {
    const byDate = new Map<string, number>();
    const split = new Map<string, Map<string, number>>();
    for (const [type, name] of [
      ["002", "沪港通"],
      ["004", "深港通"],
    ] as const) {
      const url =
        "https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPT_MUTUAL_DEAL_HISTORY&columns=TRADE_DATE,NET_DEAL_AMT&pageNumber=1&pageSize=25&sortColumns=TRADE_DATE&sortTypes=-1&source=WEB&client=WEB&filter=" +
        encodeURIComponent(`(MUTUAL_TYPE="${type}")`);
      const raw = await fetchFlowJson(url, signal, {
        Referer: "https://data.eastmoney.com/",
      });
      const parsed = mutualDealSchema.safeParse(raw);
      const rows = parsed.success ? (parsed.data.result?.data ?? []) : [];
      for (const row of rows) {
        const d = row.TRADE_DATE.slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || d > dateKey) continue;
        if (row.NET_DEAL_AMT === null || !Number.isFinite(row.NET_DEAL_AMT)) {
          continue;
        }
        const yi = row.NET_DEAL_AMT / 100; // 百万港元 -> 亿港元
        byDate.set(d, (byDate.get(d) ?? 0) + yi);
        const daySplit = split.get(d) ?? new Map<string, number>();
        daySplit.set(name, yi);
        split.set(d, daySplit);
      }
    }
    const dates = [...byDate.keys()].sort();
    const lastDate = dates[dates.length - 1];
    if (!lastDate || dates.length < 2) throw new Error("南向资金数据为空");
    const net = byDate.get(lastDate) ?? 0;
    if (Math.abs(net) > 1000) throw new Error("南向资金数值异常");
    const daySplit = split.get(lastDate);
    const detail = daySplit
      ? [...daySplit.entries()]
          .map(
            ([name, yi]) =>
              `${name}净${yi >= 0 ? "买入" : "卖出"} ${Math.abs(yi).toFixed(1)} 亿港元`,
          )
          .join(" · ")
      : null;
    return {
      ...base,
      netAmount: round2(net),
      asOf: lastDate,
      detail,
      trend: dates
        .slice(-20)
        .map((d): [string, number] => [d, round2(byDate.get(d) ?? 0)]),
      level: flowLevel(net, 50, 25),
      note: null,
      fetchedAt: new Date().toISOString(),
    };
  } catch (e) {
    return unavailableFlow(
      base,
      `暂无可靠主力资金数据：港股通南向净买入本轮抓取失败（${errText(e)}），不估算。`,
    );
  }
}

const cotSchema = z.array(
  z.object({
    report_date_as_yyyy_mm_dd: z.string(),
    cftc_contract_market_code: z.string(),
    noncomm_positions_long_all: z.string(),
    noncomm_positions_short_all: z.string(),
  }),
);

type CotDef = {
  code: string;
  module: FundFlowItem["module"];
  key: string;
  label: string;
  /** USD notional per contract at current prices; null when price missing. */
  notional: (p: FlowPrices) => number | null;
  major: number;
  notable: number;
  extra: string;
};

const COT_DEFS: CotDef[] = [
  {
    code: "13874A",
    module: "us",
    key: "us-es",
    label: "标普500期货机构持仓",
    notional: (p) => (p.spx ? 50 * p.spx : null),
    major: 60,
    notable: 30,
    extra: "美股无可靠公开日度主力净流入数据，以期货投机持仓观察机构资金方向。",
  },
  {
    code: "209742",
    module: "us",
    key: "us-nq",
    label: "纳斯达克100期货机构持仓",
    notional: (p) => (p.ndx ? 20 * p.ndx : null),
    major: 40,
    notable: 20,
    extra: "美股无可靠公开日度主力净流入数据，以期货投机持仓观察机构资金方向。",
  },
  {
    code: "043602",
    module: "bonds",
    key: "bonds-ust10",
    label: "10年期美债期货机构持仓",
    notional: () => 100_000,
    major: 80,
    notable: 40,
    extra: "净多头增加=资金入场买债，净空头增加=资金撤出债市。",
  },
  {
    code: "042601",
    module: "bonds",
    key: "bonds-ust2",
    label: "2年期美债期货机构持仓",
    notional: () => 200_000,
    major: 80,
    notable: 40,
    extra: "净多头增加=资金入场买债，净空头增加=资金撤出债市。",
  },
  {
    code: "088691",
    module: "gold",
    key: "gold-cot",
    label: "COMEX黄金期货机构持仓",
    notional: (p) => (p.gold ? 100 * p.gold : null),
    major: 30,
    notable: 15,
    extra: "黄金ETF日度申赎无稳定免费公开源，以期货投机持仓观察机构资金方向。",
  },
  {
    // COMEX 白银期货合约代码 084691，每手 5000 盎司（2026-12-26 实测有值）。
    code: "084691",
    module: "silver",
    key: "silver-cot",
    label: "COMEX白银期货机构持仓",
    notional: (p) => (p.silver ? 5000 * p.silver : null),
    major: 10,
    notable: 5,
    extra: "白银ETF（如SLV）日度持仓/申赎无稳定免费公开源，以期货投机持仓观察机构资金方向，不估算ETF流量。",
  },
  {
    code: "067651",
    module: "others",
    key: "others-crude",
    label: "WTI原油期货机构持仓",
    notional: (p) => (p.crude ? 1000 * p.crude : null),
    major: 20,
    notable: 10,
    extra: "",
  },
  {
    code: "098662",
    module: "others",
    key: "others-dxy",
    label: "美元指数期货机构持仓",
    notional: (p) => (p.dxy ? 1000 * p.dxy : null),
    major: 10,
    notable: 5,
    extra: "",
  },
];

/**
 * CFTC COT 非商业（投机）净持仓周变化，按合约乘数与现价折算美元金额。
 * 这是周度机构仓位方向，不是日度净流入，口径在每项上明示。
 */
async function fetchCotFlows(
  signal: AbortSignal,
  prices: FlowPrices,
): Promise<FundFlowItem[]> {
  const bases = COT_DEFS.map((def) => ({
    module: def.module,
    key: def.key,
    label: def.label,
    kind: "position" as const,
    currency: "USD" as const,
    periodLabel: "近一周持仓变化",
    caliber: `CFTC COT非商业（投机）净持仓周变化，按合约乘数与现价折算；周度报告（截至周二），非日度净流入。${def.extra}`,
    source: "CFTC持仓报告（COT）",
    trendLabel: "近12周净持仓折算（亿美元，现价折算）",
  }));
  try {
    const params = new URLSearchParams({
      $select:
        "report_date_as_yyyy_mm_dd,cftc_contract_market_code,noncomm_positions_long_all,noncomm_positions_short_all",
      $where: `cftc_contract_market_code in (${COT_DEFS.map((d) => `'${d.code}'`).join(",")})`,
      $order: "report_date_as_yyyy_mm_dd DESC",
      $limit: "240",
    });
    const raw = await fetchFlowJson(
      `https://publicreporting.cftc.gov/resource/6dca-aqww.json?${params}`,
      signal,
    );
    const parsed = cotSchema.safeParse(raw);
    if (!parsed.success || parsed.data.length === 0) {
      throw new Error("CFTC返回为空");
    }
    const byCode = new Map<string, Array<[string, number]>>();
    for (const row of parsed.data) {
      const d = row.report_date_as_yyyy_mm_dd.slice(0, 10);
      const long = num(row.noncomm_positions_long_all);
      const short = num(row.noncomm_positions_short_all);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || long === null || short === null) {
        continue;
      }
      const arr = byCode.get(row.cftc_contract_market_code) ?? [];
      arr.push([d, long - short]);
      byCode.set(row.cftc_contract_market_code, arr);
    }
    return COT_DEFS.map((def, i) => {
      const base = bases[i];
      if (!base) throw new Error("内部定义缺失");
      const rows = (byCode.get(def.code) ?? []).sort((a, b) =>
        a[0].localeCompare(b[0]),
      );
      const last = rows[rows.length - 1];
      const prev = rows[rows.length - 2];
      const notional = def.notional(prices);
      if (!last || !prev) {
        return unavailableFlow(
          base,
          "暂无可靠主力资金数据：CFTC持仓报告未返回该合约，不估算。",
        );
      }
      if (notional === null) {
        return unavailableFlow(
          base,
          `暂无可靠主力资金金额：现价暂缺无法折算。非商业净${last[1] >= 0 ? "多头" : "空头"} ${Math.abs(last[1] / 10_000).toFixed(1)}万手（${last[0]}）。`,
        );
      }
      const deltaContracts = last[1] - prev[1];
      const netYi = (deltaContracts * notional) / 1e8;
      return {
        ...base,
        netAmount: round2(netYi),
        asOf: last[0],
        detail: `非商业净${last[1] >= 0 ? "多头" : "空头"} ${Math.abs(last[1] / 10_000).toFixed(1)}万手 · 本周净${deltaContracts >= 0 ? "增持" : "减持"} ${Math.abs(deltaContracts).toLocaleString("zh-CN")}手`,
        trend: rows
          .slice(-12)
          .map(([d, net]): [string, number] => [
            d,
            round2((net * notional) / 1e8),
          ]),
        level: flowLevel(netYi, def.major, def.notable),
        note: null,
        fetchedAt: new Date().toISOString(),
      };
    });
  } catch (e) {
    return bases.map((base) =>
      unavailableFlow(
        base,
        `暂无可靠主力资金数据：CFTC持仓报告本轮抓取失败（${errText(e)}），不估算。`,
      ),
    );
  }
}

const stablecoinSchema = z.array(
  z.object({
    date: z.string(),
    totalCirculatingUSD: z.record(z.string(), z.number()).optional(),
  }),
);

/** 美元稳定币总市值增减 ≈ 链上美元资金入场（增发）/撤出（赎回）。 */
async function fetchStablecoinFlow(
  signal: AbortSignal,
  dateKey: string,
): Promise<FundFlowItem> {
  const base = {
    module: "crypto" as const,
    key: "crypto-stable",
    label: "稳定币资金（链上美元）",
    kind: "stablecoin" as const,
    currency: "USD" as const,
    periodLabel: "近7日增减",
    caliber:
      "美元稳定币总市值增减≈链上美元资金入场（增发）/撤出（赎回）；BTC现货ETF日净流入暂无稳定免费公开源，不估算。",
    source: "DefiLlama稳定币数据",
    trendLabel: "近30日每日增减（亿美元）",
  };
  try {
    const raw = await fetchFlowJson(
      "https://stablecoins.llama.fi/stablecoincharts/all",
      AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    );
    const parsed = stablecoinSchema.safeParse(raw);
    if (!parsed.success) throw new Error("稳定币数据格式异常");
    const points: Array<[string, number]> = [];
    for (const row of parsed.data) {
      const total = row.totalCirculatingUSD?.peggedUSD;
      const ts = Number(row.date);
      if (!total || !Number.isFinite(ts) || ts <= 0) continue;
      const d = new Date(ts * 1000).toISOString().slice(0, 10);
      if (d > dateKey) continue;
      points.push([d, total]);
    }
    points.sort((a, b) => a[0].localeCompare(b[0]));
    const last = points[points.length - 1];
    const prev1 = points[points.length - 2];
    const prev7 = points[points.length - 8];
    if (!last || !prev1 || !prev7) throw new Error("稳定币数据不足");
    if (!(last[1] > 5e10 && last[1] < 1e12)) {
      throw new Error("稳定币总市值数值异常");
    }
    const d1Yi = (last[1] - prev1[1]) / 1e8;
    const d7Yi = (last[1] - prev7[1]) / 1e8;
    const trend: Array<[string, number]> = [];
    for (let i = Math.max(1, points.length - 30); i < points.length; i++) {
      const cur = points[i];
      const before = points[i - 1];
      if (cur && before) trend.push([cur[0], round2((cur[1] - before[1]) / 1e8)]);
    }
    const level: FundFlowItem["level"] =
      Math.abs(d7Yi) >= 10 || Math.abs(d1Yi) >= 5
        ? "major"
        : Math.abs(d7Yi) >= 5 || Math.abs(d1Yi) >= 2.5
          ? "notable"
          : "normal";
    return {
      ...base,
      netAmount: round2(d7Yi),
      asOf: last[0],
      detail: `美元稳定币总市值 ${(last[1] / 1e8).toFixed(0)} 亿美元 · 近1日${d1Yi >= 0 ? "增发" : "赎回"} ${Math.abs(d1Yi).toFixed(1)} 亿美元`,
      trend,
      level,
      note: null,
      fetchedAt: new Date().toISOString(),
    };
  } catch (e) {
    return unavailableFlow(
      base,
      `暂无可靠主力资金数据：稳定币数据本轮抓取失败（${errText(e)}），不估算。`,
    );
  }
}

/**
 * Reject impossible quote values instead of displaying them as real:
 * non-positive prices, percent changes inconsistent with price/change,
 * future-dated or malformed data dates, and sparkline series that cannot
 * belong to the quoted instrument.
 */
function sanitizeQuote(q: Quote, dateKey: string): Quote {
  let { price, change, changePct, asOf, spark } = q;
  if (price !== null && !(price > 0)) {
    price = null;
    change = null;
    changePct = null;
  }
  if (price !== null && change !== null) {
    const prevClose = price - change;
    if (prevClose > 0) {
      const recomputed = (change / prevClose) * 100;
      if (changePct === null || Math.abs(changePct - recomputed) > 0.02) {
        changePct = Math.round(recomputed * 10_000) / 10_000;
      }
    }
  }
  if (changePct !== null && (changePct <= -100 || changePct > 500)) {
    changePct = null;
    change = null;
  }
  if (asOf !== null) {
    const m = asOf.match(/^(\d{4}-\d{2}-\d{2})/);
    if (!m?.[1] || m[1] < "2020-01-01" || m[1] > shiftDate(dateKey, 1)) {
      asOf = null;
    }
  }
  spark = spark.filter((v) => Number.isFinite(v) && v > 0);
  // History: valid dates only, deduped and sorted; a series whose last
  // close cannot belong to this instrument is dropped whole.
  const byDate = new Map<string, number>();
  for (const [d, c] of q.history) {
    if (
      /^\d{4}-\d{2}-\d{2}$/.test(d) &&
      d >= "2020-01-01" &&
      d <= shiftDate(dateKey, 1) &&
      Number.isFinite(c) &&
      c > 0
    ) {
      byDate.set(d, c);
    }
  }
  let history = [...byDate.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const lastHistory = history[history.length - 1];
  if (
    price !== null &&
    lastHistory &&
    Math.abs(lastHistory[1] / price - 1) > 0.35
  ) {
    history = [];
    spark = [];
  }
  if (history.length >= 2 && spark.length < 2) {
    spark = history.slice(-30).map((p) => p[1]);
  }
  const lastSpark = spark[spark.length - 1];
  if (
    price !== null &&
    lastSpark !== undefined &&
    Math.abs(lastSpark / price - 1) > 0.35
  ) {
    spark = [];
  }
  const hourly = cleanTsSeries(q.hourly, dateKey, price);
  const intraday = cleanTsSeries(q.intraday, dateKey, price);
  return {
    ...q,
    price,
    change,
    changePct,
    asOf,
    spark,
    history,
    historySource: history.length >= 2 ? q.historySource : null,
    hourly,
    hourlySource: hourly.length >= 2 ? q.hourlySource : null,
    intraday,
    intradaySource: intraday.length >= 2 ? q.intradaySource : null,
  };
}

/**
 * Hourly/intraday series discipline: valid timestamps only (market-local,
 * so allow one day of timezone slack), deduped, sorted, and dropped whole
 * when the last point cannot belong to this instrument.
 */
function cleanTsSeries(
  points: Array<[string, number]>,
  dateKey: string,
  price: number | null,
): Array<[string, number]> {
  const byTs = new Map<string, number>();
  for (const [ts, c] of points) {
    const d = ts.slice(0, 10);
    if (
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(ts) &&
      d >= shiftDate(dateKey, -120) &&
      d <= shiftDate(dateKey, 1) &&
      Number.isFinite(c) &&
      c > 0
    ) {
      byTs.set(ts, c);
    }
  }
  const sorted = [...byTs.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const last = sorted[sorted.length - 1];
  if (price !== null && last && Math.abs(last[1] / price - 1) > 0.35) {
    return [];
  }
  return sorted;
}

function timeLabelCn(iso: string): string {
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: TZ,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(iso));
}

// ---------- 长周期历史：分时/小时/日线/月线尽量回溯开盘以来（详情按需抓取） ----------

type LongHistory = {
  daily: Array<[string, number]>;
  dailySource: string | null;
  monthly: Array<[string, number]>;
  monthlySource: string | null;
  minute: Array<[string, number]>;
  minuteSource: string | null;
  hourly: Array<[string, number]>;
  hourlySource: string | null;
  note: string | null;
};

type LongDef =
  | { kind: "cn"; sina: string; tencent: string | null }
  | { kind: "hk"; tencent: string }
  | { kind: "usDaily"; sina: string }
  | { kind: "futures"; sina: string }
  | { kind: "fred"; id: string }
  | { kind: "innerFutures"; sina: string }
  | { kind: "ratio" }
  | { kind: "crypto"; product: string; start: string };

const LONG_DEFS: Record<string, LongDef> = {
  s_sh000001: { kind: "cn", sina: "sh000001", tencent: "sh000001" },
  s_sz399001: { kind: "cn", sina: "sz399001", tencent: "sz399001" },
  s_sz399006: { kind: "cn", sina: "sz399006", tencent: "sz399006" },
  s_sh000300: { kind: "cn", sina: "sh000300", tencent: "sh000300" },
  s_sh000016: { kind: "cn", sina: "sh000016", tencent: "sh000016" },
  s_sh000688: { kind: "cn", sina: "sh000688", tencent: "sh000688" },
  s_sh000905: { kind: "cn", sina: "sh000905", tencent: "sh000905" },
  s_sh000852: { kind: "cn", sina: "sh000852", tencent: "sh000852" },
  // 北证50 腾讯日K/月K 只返回 1 个点（实测），日线改用新浪日K
  // datalen=1900（覆盖 2022-05 发布以来全部），月线由日K聚合。
  s_bj899050: { kind: "cn", sina: "bj899050", tencent: null },
  rt_hkHSI: { kind: "hk", tencent: "hkHSI" },
  rt_hkHSTECH: { kind: "hk", tencent: "hkHSTECH" },
  rt_hkHSCEI: { kind: "hk", tencent: "hkHSCEI" },
  gb_inx: { kind: "usDaily", sina: ".INX" },
  gb_dji: { kind: "usDaily", sina: ".DJI" },
  gb_ixic: { kind: "usDaily", sina: ".IXIC" },
  gb_ndx: { kind: "usDaily", sina: ".NDX" },
  gb_iwm: { kind: "usDaily", sina: "IWM" },
  hf_XAU: { kind: "futures", sina: "XAU" },
  hf_GC: { kind: "futures", sina: "GC" },
  hf_XAG: { kind: "futures", sina: "XAG" },
  hf_SI: { kind: "futures", sina: "SI" },
  // 沪银连续（上期所白银期货主力连续）：新浪内盘期货日K自 2012-05-10
  // 上市以来全历史（2026-12-26 实测）；分钟线时间标注为下一交易日、
  // 无法可靠还原真实时刻，不做分时/小时图。
  nf_AG0: { kind: "innerFutures", sina: "AG0" },
  // 金银比：伦敦金与伦敦银日K按日期对齐相除，月线聚合。
  gs_ratio: { kind: "ratio" },
  hf_CL: { kind: "futures", sina: "CL" },
  znb_VIX: { kind: "fred", id: "VIXCLS" },
  fx_susdcny: { kind: "fred", id: "DEXCHUS" },
  "BTC-USD": { kind: "crypto", product: "BTC-USD", start: "2015-07-01" },
  "ETH-USD": { kind: "crypto", product: "ETH-USD", start: "2016-05-01" },
  "SOL-USD": { kind: "crypto", product: "SOL-USD", start: "2021-06-01" },
};

/**
 * 四个周期都尽量回溯到开盘/上市以来（2026-12-26 实测各源上限）：
 * - 日线/月线：A股/港股腾讯日K按 5 年一段分页（上证自 1990-12-19 开盘、
 *   恒指自 1989-01-02），月线腾讯月K；美股/全球期货新浪全历史日K、
 *   FRED 全历史、Coinbase 日线分页，月线按月末收盘聚合。起始日期如实
 *   显示，不冒充更早的历史。北证50 腾讯日K 只返回 1 点，改用新浪日K
 *   datalen=1900（覆盖 2022-05 发布以来全部）。
 * - 小时线：数据源不提供上市以来小时K，取可得最长——A股新浪 60分钟K
 *   datalen=1900（约 475 个交易日，新浪上限约 1970 根，超限返回 null）；
 *   美股新浪 60分钟K 1023 根（约 7 个月）；港股腾讯近5日分钟线整点聚合；
 *   加密 Coinbase 小时线分页近1年。期货/VIX/汇率无多日小时源，留空，
 *   详情回退快照里的最近时段小时线。
 * - 分时线：同理取可得最长——A股新浪 5分钟K datalen=1900（约 40 个
 *   交易日）；美股新浪 5分钟K 1023 根（约 13 个交易日）；港股腾讯
 *   day/query 近5日分钟线；加密 Coinbase 5分钟K 近5日。详情默认只显示
 *   最近一日，可切近5日/全部可得。
 * 沪金、上海银Ag(T+D)与美元指数暂无可靠长周期来源，返回空并注明。
 */
async function fetchLongHistory(
  key: string,
  dateKey: string,
): Promise<LongHistory> {
  const empty: LongHistory = {
    daily: [],
    dailySource: null,
    monthly: [],
    monthlySource: null,
    minute: [],
    minuteSource: null,
    hourly: [],
    hourlySource: null,
    note: null,
  };
  const def = LONG_DEFS[key];
  if (!def) {
    return {
      ...empty,
      note: "该指标暂无可靠的长周期日K与月线来源，本期只显示分时/小时与近90日走势。",
    };
  }
  const signal = AbortSignal.timeout(60_000);
  const sinaHeaders = { Referer: "https://finance.sina.com.cn" };
  const clean = (points: Array<[string, number]>) => {
    const byDate = new Map<string, number>();
    for (const [d, c] of points) {
      if (
        /^\d{4}-\d{2}-\d{2}$/.test(d) &&
        d >= "1980-01-01" &&
        d <= shiftDate(dateKey, 1) &&
        Number.isFinite(c) &&
        c > 0
      ) {
        byDate.set(d, c);
      }
    }
    return [...byDate.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  };
  const cleanTs = (points: Array<[string, number]>) => {
    const byTs = new Map<string, number>();
    for (const [ts, c] of points) {
      if (
        /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(ts) &&
        ts.slice(0, 10) >= "1980-01-01" &&
        ts.slice(0, 10) <= shiftDate(dateKey, 1) &&
        Number.isFinite(c) &&
        c > 0
      ) {
        byTs.set(ts, c);
      }
    }
    return [...byTs.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  };
  const monthlyOf = (points: Array<[string, number]>) => {
    const byMonth = new Map<string, [string, number]>();
    for (const point of clean(points)) byMonth.set(point[0].slice(0, 7), point);
    return [...byMonth.values()];
  };
  const tencentKline = async (
    symbol: string,
    period: "day" | "month",
    param: string,
  ): Promise<Array<[string, number]>> => {
    const res = await fetch(
      `https://web.ifzq.gtimg.cn/appstock/app/kline/kline?param=${symbol},${period},${param}`,
      { signal },
    );
    if (!res.ok) throw new Error(`腾讯K线 HTTP ${res.status}`);
    const body = (await res.json()) as {
      data?: Record<string, Record<string, unknown>>;
    };
    const rows = body.data?.[symbol]?.[period];
    if (!Array.isArray(rows)) return [];
    // 行格式 [日期, 开, 收, 高, 低, 量]
    return rows.flatMap((row) => {
      if (!Array.isArray(row)) return [];
      const d = typeof row[0] === "string" ? row[0] : null;
      const c = num(typeof row[2] === "string" ? row[2] : null);
      return d && c !== null ? [[d, c] as [string, number]] : [];
    });
  };
  // 腾讯日K单次 count 上限 2000 且超限截断起始段，按 5 年一段分页拼全历史。
  const tencentDailyAll = async (
    symbol: string,
  ): Promise<Array<[string, number]>> => {
    const endYear = Number(dateKey.slice(0, 4));
    const chunks: Array<[number, number]> = [];
    for (let y = 1989; y <= endYear; y += 5) chunks.push([y, y + 4]);
    const pages = await Promise.all(
      chunks.map(([from, to]) =>
        tencentKline(symbol, "day", `${from}-01-01,${to}-12-31,2000`).catch(
          () => [] as Array<[string, number]>,
        ),
      ),
    );
    return clean(pages.flat());
  };
  // 新浪 A股分钟/小时K：scale 5/60，datalen 上限约 1970，取 1900。
  const sinaCnBars = async (
    symbol: string,
    scale: number,
    datalen: number,
  ): Promise<Array<[string, number]>> => {
    const rows = await fetchJsonpRows(
      `https://quotes.sina.cn/cn/api/jsonp_v2.php/var%20_=/CN_MarketData.getKLineData?symbol=${symbol}&scale=${scale}&ma=no&datalen=${datalen}`,
      signal,
      sinaHeaders,
    );
    return rows.flatMap((r) => {
      const d = strField(r, "day");
      const c = num(strField(r, "close"));
      return d && c !== null
        ? [[d.slice(0, 16), c] as [string, number]]
        : [];
    });
  };
  // 新浪美股分钟/小时K：type 5/60，各返回最近 1023 根。
  const sinaUsBars = async (
    symbol: string,
    type: number,
  ): Promise<Array<[string, number]>> => {
    const rows = await fetchJsonpRows(
      `https://stock.finance.sina.com.cn/usstock/api/jsonp_v2.php/var%20_=/US_MinKService.getMinK?symbol=${symbol}&type=${type}`,
      signal,
      sinaHeaders,
    );
    return rows.flatMap((r) => {
      const d = strField(r, "d");
      const c = num(strField(r, "c"));
      return d && c !== null
        ? [[d.slice(0, 16), c] as [string, number]]
        : [];
    });
  };

  try {
    switch (def.kind) {
      case "cn": {
        const [tencentDaily, monthlyRaw, hourly, minute] = await Promise.all([
          def.tencent
            ? tencentDailyAll(def.tencent)
            : Promise.resolve([] as Array<[string, number]>),
          def.tencent
            ? tencentKline(def.tencent, "month", ",,800").catch(
                () => [] as Array<[string, number]>,
              )
            : Promise.resolve([] as Array<[string, number]>),
          sinaCnBars(def.sina, 60, 1900).catch(
            () => [] as Array<[string, number]>,
          ),
          sinaCnBars(def.sina, 5, 1900).catch(
            () => [] as Array<[string, number]>,
          ),
        ]);
        // 腾讯分页取不到足够历史时（如北证50）回退新浪日K最长一档。
        let daily = tencentDaily;
        let dailySource = "腾讯行情日K";
        if (daily.length < 100) {
          const rows = await sinaCnBars(def.sina, 240, 1900);
          daily = clean(rows.map(([d, c]) => [d.slice(0, 10), c]));
          dailySource = "新浪财经日K";
        }
        const monthly = def.tencent
          ? clean(monthlyRaw)
          : monthlyOf(daily);
        return {
          daily,
          dailySource,
          monthly,
          monthlySource: def.tencent
            ? "腾讯行情月K"
            : `${dailySource}聚合月线`,
          minute: cleanTs(minute),
          minuteSource: "新浪财经5分钟K",
          hourly: cleanTs(hourly),
          hourlySource: "新浪财经60分钟K",
          note: null,
        };
      }
      case "hk": {
        const [daily, monthly, minute] = await Promise.all([
          tencentDailyAll(def.tencent),
          tencentKline(def.tencent, "month", ",,800"),
          tencentMinuteDays(def.tencent, signal).catch(
            () => [] as Array<[string, number]>,
          ),
        ]);
        const minuteClean = cleanTs(minute);
        // 小时线：近5日分钟线取整点（10:00/11:00/12:00/14:00/15:00/16:00）。
        const hourly = minuteClean.filter(([ts]) => ts.endsWith(":00"));
        return {
          daily,
          dailySource: "腾讯行情日K",
          monthly: clean(monthly),
          monthlySource: "腾讯行情月K",
          minute: minuteClean,
          minuteSource: "腾讯行情分钟线（近5日）",
          hourly,
          hourlySource: "腾讯行情分钟线整点聚合（近5日）",
          note: null,
        };
      }
      case "usDaily":
      case "futures": {
        const url =
          def.kind === "usDaily"
            ? `https://stock.finance.sina.com.cn/usstock/api/jsonp_v2.php/var%20_=/US_MinKService.getDailyK?symbol=${def.sina}`
            : `https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20_=/GlobalFuturesService.getGlobalFuturesDailyKLine?symbol=${def.sina}`;
        const [rows, hourly, minute] = await Promise.all([
          fetchJsonpRows(url, signal, sinaHeaders),
          def.kind === "usDaily"
            ? sinaUsBars(def.sina, 60).catch(
                () => [] as Array<[string, number]>,
              )
            : Promise.resolve([] as Array<[string, number]>),
          def.kind === "usDaily"
            ? sinaUsBars(def.sina, 5).catch(
                () => [] as Array<[string, number]>,
              )
            : Promise.resolve([] as Array<[string, number]>),
        ]);
        const all = rows.flatMap((r) => {
          const d = strField(r, def.kind === "usDaily" ? "d" : "date");
          const c = num(strField(r, def.kind === "usDaily" ? "c" : "close"));
          return d && c !== null ? [[d, c] as [string, number]] : [];
        });
        const source =
          def.kind === "usDaily"
            ? "新浪财经美股日K"
            : "新浪财经全球期货日K";
        return {
          daily: clean(all),
          dailySource: source,
          monthly: monthlyOf(all),
          monthlySource: `${source}聚合月线`,
          minute: cleanTs(minute),
          minuteSource:
            def.kind === "usDaily" ? "新浪财经美股5分钟K（美东时间）" : null,
          hourly: cleanTs(hourly),
          hourlySource:
            def.kind === "usDaily" ? "新浪财经美股60分钟K（美东时间）" : null,
          note: null,
        };
      }
      case "innerFutures": {
        const rows = await fetchJsonpRows(
          `https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20_=/InnerFuturesNewService.getDailyKLine?symbol=${def.sina}`,
          signal,
          sinaHeaders,
        );
        const all = rows.flatMap((r) => {
          const d = strField(r, "d");
          const c = num(strField(r, "c"));
          return d && c !== null ? [[d, c] as [string, number]] : [];
        });
        return {
          daily: clean(all),
          dailySource: "新浪财经内盘期货日K",
          monthly: monthlyOf(all),
          monthlySource: "新浪财经内盘期货日K聚合月线",
          minute: [],
          minuteSource: null,
          hourly: [],
          hourlySource: null,
          note: null,
        };
      }
      case "ratio": {
        const loadDaily = async (symbol: string) => {
          const rows = await fetchJsonpRows(
            `https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20_=/GlobalFuturesService.getGlobalFuturesDailyKLine?symbol=${symbol}`,
            signal,
            sinaHeaders,
          );
          return new Map(
            rows.flatMap((r) => {
              const d = strField(r, "date");
              const c = num(strField(r, "close"));
              return d && c !== null && c > 0
                ? [[d, c] as [string, number]]
                : [];
            }),
          );
        };
        const [goldDaily, silverDaily] = await Promise.all([
          loadDaily("XAU"),
          loadDaily("XAG"),
        ]);
        const all: Array<[string, number]> = [];
        for (const [d, g] of goldDaily) {
          const sv = silverDaily.get(d);
          if (sv) all.push([d, Math.round((g / sv) * 100) / 100]);
        }
        return {
          daily: clean(all),
          dailySource: "伦敦金÷伦敦银日K计算（新浪财经）",
          monthly: monthlyOf(all),
          monthlySource: "伦敦金÷伦敦银日K计算聚合月线（新浪财经）",
          minute: [],
          minuteSource: null,
          hourly: [],
          hourlySource: null,
          note: null,
        };
      }
      case "fred": {
        const res = await fetch(
          `https://fred.stlouisfed.org/graph/fredgraph.csv?id=${def.id}`,
          { signal },
        );
        if (!res.ok) throw new Error(`FRED ${def.id} HTTP ${res.status}`);
        const all = (await res.text())
          .trim()
          .split("\n")
          .slice(1)
          .flatMap((line) => {
            const [d, v] = line.split(",");
            const c = num(v);
            return d && c !== null ? [[d, c] as [string, number]] : [];
          });
        return {
          daily: clean(all),
          dailySource: `FRED · ${def.id}`,
          monthly: monthlyOf(all),
          monthlySource: `FRED · ${def.id} 聚合月线`,
          minute: [],
          minuteSource: null,
          hourly: [],
          hourlySource: null,
          note: null,
        };
      }
      case "crypto": {
        // Coinbase 日线每请求至多 300 根，按 290 天分页并行抓取全历史；
        // 小时线分页近1年、5分钟线近5日（标签换算北京时间）。
        const coinbase = async (
          granularity: number,
          startSec: number,
          endSec: number,
        ): Promise<Array<[string, number]>> => {
          const span = granularity * 290;
          const chunks: Array<[number, number]> = [];
          for (let s = startSec; s < endSec; s += span) {
            chunks.push([s, Math.min(s + span, endSec)]);
          }
          const pages: Array<Array<[string, number]>> = [];
          for (let i = 0; i < chunks.length; i += 10) {
            const batch = await Promise.all(
              chunks.slice(i, i + 10).map(async ([s, e]) => {
                const res = await fetch(
                  `https://api.exchange.coinbase.com/products/${def.product}/candles?granularity=${granularity}&start=${new Date(s * 1000).toISOString()}&end=${new Date(e * 1000).toISOString()}`,
                  {
                    signal,
                    headers: { "User-Agent": "jin-rong-ri-bao-kan-ban" },
                  },
                );
                if (!res.ok) throw new Error(`Coinbase HTTP ${res.status}`);
                const rows = (await res.json()) as unknown;
                if (!Array.isArray(rows)) return [];
                // 行格式 [时间戳秒, 低, 高, 开, 收, 量]，时间为 UTC 桶起点
                return rows.flatMap((row) => {
                  if (!Array.isArray(row)) return [];
                  const ts = typeof row[0] === "number" ? row[0] : null;
                  const c = typeof row[4] === "number" ? row[4] : null;
                  if (ts === null || c === null) return [];
                  if (granularity >= 86400) {
                    return [
                      [
                        new Date(ts * 1000).toISOString().slice(0, 10),
                        c,
                      ] as [string, number],
                    ];
                  }
                  // 标签用桶结束时刻的北京时间
                  const label = new Date(
                    (ts + granularity + 8 * 3600) * 1000,
                  )
                    .toISOString()
                    .slice(0, 16)
                    .replace("T", " ");
                  return [[label, c] as [string, number]];
                });
              }),
            );
            pages.push(...batch);
          }
          return pages.flat();
        };
        const nowSec = Math.floor(Date.now() / 1000);
        const dailyStart = Math.floor(
          Date.parse(`${def.start}T00:00:00Z`) / 1000,
        );
        const [all, hourly, minute] = await Promise.all([
          coinbase(86400, dailyStart, nowSec),
          coinbase(3600, nowSec - 366 * 86400, nowSec).catch(
            () => [] as Array<[string, number]>,
          ),
          coinbase(300, nowSec - 5 * 86400, nowSec).catch(
            () => [] as Array<[string, number]>,
          ),
        ]);
        return {
          daily: clean(all),
          dailySource: "Coinbase 日线",
          monthly: monthlyOf(all),
          monthlySource: "Coinbase 日线聚合月线",
          minute: cleanTs(minute),
          minuteSource: "Coinbase 5分钟K（北京时间）",
          hourly: cleanTs(hourly),
          hourlySource: "Coinbase 小时线（近1年，北京时间）",
          note: null,
        };
      }
    }
  } catch (e) {
    return {
      ...empty,
      note: `长周期走势暂时取不到（${errText(e)}），先显示已有走势，可稍后重试。`,
    };
  }
}

/**
 * 腾讯 day/query：最近 5 个交易日的分钟线（A股/港股）。
 * 返回 [["YYYY-MM-DD HH:mm", 价格], ...] 升序。
 */
async function tencentMinuteDays(
  symbol: string,
  signal: AbortSignal,
): Promise<Array<[string, number]>> {
  const res = await fetch(
    `https://web.ifzq.gtimg.cn/appstock/app/day/query?code=${symbol}`,
    { signal },
  );
  if (!res.ok) throw new Error(`腾讯分钟线 HTTP ${res.status}`);
  const body = (await res.json()) as {
    data?: Record<
      string,
      { data?: Array<{ date?: string; data?: string[] }> }
    >;
  };
  const days = body.data?.[symbol]?.data;
  if (!Array.isArray(days)) return [];
  const points: Array<[string, number]> = [];
  for (const day of days) {
    const raw = day.date ?? "";
    if (!/^\d{8}$/.test(raw) || !Array.isArray(day.data)) continue;
    const date = `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`;
    for (const line of day.data) {
      const [hm, price] = line.split(" ");
      const c = num(price);
      if (hm && /^\d{4}$/.test(hm) && c !== null) {
        points.push([`${date} ${hm.slice(0, 2)}:${hm.slice(2, 4)}`, c]);
      }
    }
  }
  return points;
}

// ---------- 新浪行情 ----------

const SINA_CODES = [
  "s_sh000001", // 上证指数
  "s_sz399001", // 深证成指
  "s_sz399006", // 创业板指
  "s_sh000300", // 沪深300
  "s_sh000016", // 上证50
  "s_sh000688", // 科创50
  "s_sh000905", // 中证500
  "s_sh000852", // 中证1000
  "s_bj899050", // 北证50
  "rt_hkHSI", // 恒生指数
  "rt_hkHSTECH", // 恒生科技
  "rt_hkHSCEI", // 国企指数
  "hf_XAU", // 伦敦金
  "hf_GC", // COMEX黄金
  "gds_AU9999", // 沪金 Au99.99
  "hf_XAG", // 伦敦银（现货白银）
  "hf_SI", // COMEX白银（纽约白银）
  "nf_AG0", // 沪银连续（上期所白银期货主力连续）
  "gds_AGTD", // 上海银 Ag(T+D)（上海黄金交易所白银延期）
  "gb_inx", // 标普500
  "gb_dji", // 道琼斯
  "gb_ixic", // 纳斯达克综合
  "gb_ndx", // 纳斯达克100
  "gb_iwm", // 罗素2000 ETF (IWM)
  "znb_VIX", // VIX 恐慌指数
  "hf_CL", // 纽约原油
  "fx_susdcny", // 美元/在岸人民币
  "DINIW", // 美元指数
].join(",");

async function fetchSina(signal: AbortSignal) {
  const res = await fetch(`https://hq.sinajs.cn/list=${SINA_CODES}`, {
    signal,
    headers: { Referer: "https://finance.sina.com.cn" },
  });
  if (!res.ok) throw new Error(`新浪行情 HTTP ${res.status}`);
  const text = new TextDecoder("gbk").decode(await res.arrayBuffer());
  const raw = new Map<string, string[]>();
  for (const line of text.split("\n")) {
    const m = line.match(/hq_str_([A-Za-z0-9_]+)="([^"]*)"/);
    if (m?.[1] && m[2]) raw.set(m[1], m[2].split(","));
  }
  if (raw.size === 0) throw new Error("新浪行情返回为空");

  const aShares: Quote[] = [];
  const aDefs: Array<[string, string]> = [
    ["s_sh000001", "上证指数"],
    ["s_sz399001", "深证成指"],
    ["s_sz399006", "创业板指"],
    ["s_sh000300", "沪深300"],
    ["s_sh000016", "上证50"],
    ["s_sh000688", "科创50"],
    ["s_sh000905", "中证500"],
    ["s_sh000852", "中证1000"],
    ["s_bj899050", "北证50"],
  ];
  let turnoverWan = 0;
  for (const [code, name] of aDefs) {
    const f = raw.get(code);
    if (!f) continue;
    // name, price, change, pct, volume, amount(万元)
    const amountWan = num(f[5]);
    if ((code === "s_sh000001" || code === "s_sz399001") && amountWan) {
      turnoverWan += amountWan;
    }
    aShares.push({
      key: code,
      name,
      price: num(f[1]),
      change: num(f[2]),
      changePct: num(f[3]),
      unit: "点",
      asOf: null,
      // 北证50 的成交额字段单位是元，其余指数是万元
      extra: amountWan
        ? `成交额 ${code === "s_bj899050" ? `${(amountWan / 1e8).toFixed(1)} 亿元` : fmtYi(amountWan)}`
        : null,
      spark: [],
      history: [],
      historySource: null,
      hourly: [],
      hourlySource: null,
      intraday: [],
      intradaySource: null,
      source: "新浪财经",
    });
  }
  if (turnoverWan > 0 && aShares[0]) {
    aShares[0] = {
      ...aShares[0],
      extra: `沪深两市成交额 ${fmtYi(turnoverWan)}`,
    };
  }

  const hk: Quote[] = [];
  const hkDefs: Array<[string, string]> = [
    ["rt_hkHSI", "恒生指数"],
    ["rt_hkHSTECH", "恒生科技指数"],
    ["rt_hkHSCEI", "恒生中国企业指数"],
  ];
  for (const [code, name] of hkDefs) {
    const f = raw.get(code);
    if (!f) continue;
    // code,name,昨收,今开,最高,最低,现价,涨跌,涨跌幅,...,52周高,52周低,日期,时间
    hk.push({
      key: code,
      name,
      price: num(f[6]),
      change: num(f[7]),
      changePct: num(f[8]),
      unit: "点",
      asOf: f[17] ? `${f[17].replaceAll("/", "-")} ${f[18] ?? ""}`.trim() : null,
      extra:
        f[15] && f[16] ? `52周 ${fmtNum(num(f[16]))} – ${fmtNum(num(f[15]))}` : null,
      spark: [],
      history: [],
      historySource: null,
      hourly: [],
      hourlySource: null,
      intraday: [],
      intradaySource: null,
      source: "新浪财经",
    });
  }

  const gold: Quote[] = [];
  const xau = raw.get("hf_XAU");
  if (xau) gold.push(futuresQuote("hf_XAU", "伦敦金（现货）", xau, "美元/盎司"));
  const gc = raw.get("hf_GC");
  if (gc) gold.push(futuresQuote("hf_GC", "COMEX 黄金期货", gc, "美元/盎司"));
  const au = raw.get("gds_AU9999");
  if (au) {
    const price = num(au[0]);
    const prev = num(au[7]);
    gold.push({
      key: "gds_AU9999",
      name: "沪金 Au99.99",
      price,
      change: price !== null && prev ? round2(price - prev) : null,
      changePct:
        price !== null && prev ? round2(((price - prev) / prev) * 100) : null,
      unit: "元/克",
      asOf: au[12] ?? null,
      extra: null,
      spark: [],
      history: [],
      historySource: null,
      hourly: [],
      hourlySource: null,
      intraday: [],
      intradaySource: null,
      source: "新浪财经",
    });
  }

  // 白银（2026-12-26 实测：伦敦银 42.62、COMEX白银 42.83、沪银连续
  // 10281 元/千克、上海银Ag(T+D) 10270 元/千克）。
  const silver: Quote[] = [];
  const xag = raw.get("hf_XAG");
  if (xag) silver.push(futuresQuote("hf_XAG", "伦敦银（现货）", xag, "美元/盎司"));
  const si = raw.get("hf_SI");
  if (si) silver.push(futuresQuote("hf_SI", "COMEX 白银期货", si, "美元/盎司"));
  const ag0 = raw.get("nf_AG0");
  if (ag0) {
    // 内盘期货格式: 名称,时间,今开,最高,最低,?,买价,卖价,最新价,结算价,
    // 昨结算,买量,卖量,成交量,持仓量,市场,品种,日期,...
    const price = num(ag0[8]);
    const prevSettle = num(ag0[10]);
    silver.push({
      key: "nf_AG0",
      name: "沪银连续（上期所）",
      price,
      change:
        price !== null && prevSettle ? round2(price - prevSettle) : null,
      changePct:
        price !== null && prevSettle
          ? round2(((price - prevSettle) / prevSettle) * 100)
          : null,
      unit: "元/千克",
      asOf: ag0[17] ?? null,
      extra:
        ag0[3] && ag0[4]
          ? `日内 ${fmtNum(num(ag0[4]))} – ${fmtNum(num(ag0[3]))} · 白银期货主力连续`
          : "白银期货主力连续",
      spark: [],
      history: [],
      historySource: null,
      hourly: [],
      hourlySource: null,
      intraday: [],
      intradaySource: null,
      source: "新浪财经",
    });
  }
  const agtd = raw.get("gds_AGTD");
  if (agtd) {
    silver.push(futuresQuote("gds_AGTD", "上海银 Ag(T+D)", agtd, "元/千克"));
  }
  // 金银比 = 伦敦金 ÷ 伦敦银（同一数据源同一时点计算，非独立行情源）。
  const xauPrice = xau ? num(xau[0]) : null;
  const xagPrice = xag ? num(xag[0]) : null;
  const xauPrev = xau ? num(xau[7]) : null;
  const xagPrev = xag ? num(xag[7]) : null;
  if (xauPrice && xagPrice) {
    const ratio = xauPrice / xagPrice;
    const prevRatio = xauPrev && xagPrev ? xauPrev / xagPrev : null;
    silver.push({
      key: "gs_ratio",
      name: "金银比",
      price: round2(ratio),
      change: prevRatio ? round2(ratio - prevRatio) : null,
      changePct: prevRatio
        ? round2(((ratio - prevRatio) / prevRatio) * 100)
        : null,
      unit: "倍",
      asOf: xag?.[12] ? `${xag[12]} ${xag[6] ?? ""}`.trim() : null,
      extra: "伦敦金÷伦敦银，1盎司黄金可换白银盎司数",
      spark: [],
      history: [],
      historySource: null,
      hourly: [],
      hourlySource: null,
      intraday: [],
      intradaySource: null,
      source: "新浪财经（伦敦金÷伦敦银计算值）",
    });
  }

  const us: Quote[] = [];
  const usDefs: Array<[string, string, string, string | null]> = [
    ["gb_inx", "标普500", "点", null],
    ["gb_dji", "道琼斯工业", "点", null],
    ["gb_ixic", "纳斯达克综合", "点", null],
    ["gb_ndx", "纳斯达克100", "点", null],
    // 罗素2000 指数本身新浪无代码，用跟踪它的 IWM ETF 价格，标注清楚。
    ["gb_iwm", "罗素2000 ETF · IWM", "美元", "跟踪罗素2000小盘股指数"],
  ];
  for (const [code, name, unit, note] of usDefs) {
    const f = raw.get(code);
    if (!f) continue;
    // name, price, pct, datetime, change, open, high, low, 52周高, 52周低, ...
    us.push({
      key: code,
      name,
      price: num(f[1]),
      change: num(f[4]),
      changePct: num(f[2]),
      unit,
      asOf: f[3] ?? null,
      extra:
        note ??
        (f[8] && f[9] ? `52周 ${fmtNum(num(f[9]))} – ${fmtNum(num(f[8]))}` : null),
      spark: [],
      history: [],
      historySource: null,
      hourly: [],
      hourlySource: null,
      intraday: [],
      intradaySource: null,
      source: "新浪财经",
    });
  }
  const vix = raw.get("znb_VIX");
  if (vix) {
    // name, price, change, pct, , , 日期, 时间, 昨收, ...
    us.push({
      key: "znb_VIX",
      name: "VIX 恐慌指数",
      price: num(vix[1]),
      change: num(vix[2]),
      changePct: num(vix[3]),
      unit: "",
      asOf: vix[6] ? `${vix[6]} ${vix[7] ?? ""}`.trim() : null,
      extra: "标普500期权隐含波动率",
      spark: [],
      history: [],
      historySource: null,
      hourly: [],
      hourlySource: null,
      intraday: [],
      intradaySource: null,
      source: "新浪财经",
    });
  }

  const others: Quote[] = [];
  const cl = raw.get("hf_CL");
  if (cl) others.push(futuresQuote("hf_CL", "纽约原油 WTI", cl, "美元/桶"));
  const fx = raw.get("fx_susdcny");
  if (fx) {
    others.push({
      key: "fx_susdcny",
      name: "美元/在岸人民币",
      price: num(fx[8]) ?? num(fx[1]),
      change: null,
      changePct: null,
      unit: "",
      asOf: fx[17] ?? null,
      extra: null,
      spark: [],
      history: [],
      historySource: null,
      hourly: [],
      hourlySource: null,
      intraday: [],
      intradaySource: null,
      source: "新浪财经",
    });
  }
  const dxy = raw.get("DINIW");
  if (dxy) {
    others.push({
      key: "DINIW",
      name: "美元指数",
      price: num(dxy[1]),
      change: null,
      changePct: null,
      unit: "",
      asOf: dxy[10] ?? null,
      extra: null,
      spark: [],
      history: [],
      historySource: null,
      hourly: [],
      hourlySource: null,
      intraday: [],
      intradaySource: null,
      source: "新浪财经",
    });
  }

  return { aShares, hk, us, gold, silver, others };
}

/** hf_* 期货格式: 现价,?,买价,卖价,最高,最低,时间,昨收,今开,...,日期,名称 */
function futuresQuote(
  key: string,
  name: string,
  f: string[],
  unit: string,
): Quote {
  const price = num(f[0]);
  const prev = num(f[7]);
  return {
    key,
    name,
    price,
    change: price !== null && prev ? round2(price - prev) : null,
    changePct: price !== null && prev ? round2(((price - prev) / prev) * 100) : null,
    unit,
    asOf: f[12] ? `${f[12]} ${f[6] ?? ""}`.trim() : null,
    extra:
      f[4] && f[5] ? `日内 ${fmtNum(num(f[5]))} – ${fmtNum(num(f[4]))}` : null,
    spark: [],
    history: [],
    historySource: null,
    hourly: [],
    hourlySource: null,
    intraday: [],
    intradaySource: null,
    source: "新浪财经",
  };
}

type HistorySeries = {
  points: Array<[string, number]>;
  source: string;
};

/**
 * 近90个交易日日收盘序列（点击卡片看走势）。每个标的独立抓取、独立失败：
 * 某条曲线取不到只影响该卡片，不拖垮整期日报。沪金 Au99.99、上海银
 * Ag(T+D) 与美元指数
 * 暂无可靠日K来源，保持无曲线，详情里如实说明。
 */
async function fetchHistories(
  dateKey: string,
  signal: AbortSignal,
): Promise<Map<string, HistorySeries>> {
  const out = new Map<string, HistorySeries>();
  const jobs: Array<Promise<void>> = [];
  const add = (
    key: string,
    source: string,
    load: () => Promise<Array<[string, number]>>,
  ) => {
    jobs.push(
      load()
        .then((points) => {
          const valid = points
            .filter(
              ([d, c]) =>
                /^\d{4}-\d{2}-\d{2}$/.test(d) && d <= dateKey && c > 0,
            )
            .sort((a, b) => a[0].localeCompare(b[0]))
            .slice(-90);
          if (valid.length >= 2) out.set(key, { points: valid, source });
        })
        .catch(() => {
          // 单条曲线缺失不影响主数据
        }),
    );
  };
  const sinaHeaders = { Referer: "https://finance.sina.com.cn" };
  const timed = () =>
    AbortSignal.any([signal, AbortSignal.timeout(25_000)]);

  // A股指数：新浪 CN K线
  const aDefs: Array<[string, string]> = [
    ["s_sh000001", "sh000001"],
    ["s_sz399001", "sz399001"],
    ["s_sz399006", "sz399006"],
    ["s_sh000300", "sh000300"],
    ["s_sh000016", "sh000016"],
    ["s_sh000688", "sh000688"],
    ["s_sh000905", "sh000905"],
    ["s_sh000852", "sh000852"],
    ["s_bj899050", "bj899050"],
  ];
  for (const [key, symbol] of aDefs) {
    add(key, "新浪财经日K", async () => {
      const rows = await fetchJsonpRows(
        `https://quotes.sina.cn/cn/api/jsonp_v2.php/var%20_=/CN_MarketData.getKLineData?symbol=${symbol}&scale=240&ma=no&datalen=90`,
        timed(),
        sinaHeaders,
      );
      return rows.flatMap((r) => {
        const d = strField(r, "day");
        const c = num(strField(r, "close"));
        return d && c !== null ? [[d, c] as [string, number]] : [];
      });
    });
  }

  // 港股指数：腾讯 K线（新浪港股 K线服务不可用；需显式起止日期）
  const hkDefs: Array<[string, string]> = [
    ["rt_hkHSI", "hkHSI"],
    ["rt_hkHSTECH", "hkHSTECH"],
    ["rt_hkHSCEI", "hkHSCEI"],
  ];
  for (const [key, symbol] of hkDefs) {
    add(key, "腾讯行情日K", async () => {
      const from = shiftDate(dateKey, -150);
      const res = await fetch(
        `https://web.ifzq.gtimg.cn/appstock/app/kline/kline?param=${symbol},day,${from},${dateKey},120`,
        { signal: timed() },
      );
      if (!res.ok) throw new Error(`腾讯K线 HTTP ${res.status}`);
      const body = (await res.json()) as {
        data?: Record<string, { day?: unknown }>;
      };
      const day = body.data?.[symbol]?.day;
      if (!Array.isArray(day)) return [];
      // 行格式 [日期, 开, 收, 高, 低, 量]
      return day.flatMap((row) => {
        if (!Array.isArray(row)) return [];
        const d = typeof row[0] === "string" ? row[0] : null;
        const c = num(typeof row[2] === "string" ? row[2] : null);
        return d && c !== null ? [[d, c] as [string, number]] : [];
      });
    });
  }

  // 美股指数与 IWM：新浪美股日K（返回全历史，取最后90日；VIX 无此代码）
  const usDefs: Array<[string, string]> = [
    ["gb_inx", ".INX"],
    ["gb_dji", ".DJI"],
    ["gb_ixic", ".IXIC"],
    ["gb_ndx", ".NDX"],
    ["gb_iwm", "IWM"],
  ];
  for (const [key, symbol] of usDefs) {
    add(key, "新浪财经美股日K", async () => {
      const rows = await fetchJsonpRows(
        `https://stock.finance.sina.com.cn/usstock/api/jsonp_v2.php/var%20_=/US_MinKService.getDailyK?symbol=${symbol}`,
        timed(),
        sinaHeaders,
      );
      return rows.flatMap((r) => {
        const d = strField(r, "d");
        const c = num(strField(r, "c"));
        return d && c !== null ? [[d, c] as [string, number]] : [];
      });
    });
  }

  // 伦敦金 / COMEX金 / 伦敦银 / COMEX银 / 纽约原油：新浪全球期货日K
  const futDefs: Array<[string, string]> = [
    ["hf_XAU", "XAU"],
    ["hf_GC", "GC"],
    ["hf_XAG", "XAG"],
    ["hf_SI", "SI"],
    ["hf_CL", "CL"],
  ];
  for (const [key, symbol] of futDefs) {
    add(key, "新浪财经全球期货日K", async () => {
      const rows = await fetchJsonpRows(
        `https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20_=/GlobalFuturesService.getGlobalFuturesDailyKLine?symbol=${symbol}`,
        timed(),
        sinaHeaders,
      );
      return rows.flatMap((r) => {
        const d = strField(r, "date");
        const c = num(strField(r, "close"));
        return d && c !== null ? [[d, c] as [string, number]] : [];
      });
    });
  }

  // VIX 与美元/人民币：FRED 日序列（有数日滞后，详情标注来源与日期）
  const fredDefs: Array<[string, string, string]> = [
    ["znb_VIX", "VIXCLS", "FRED · VIXCLS"],
    ["fx_susdcny", "DEXCHUS", "FRED · DEXCHUS"],
  ];
  for (const [key, id, source] of fredDefs) {
    add(key, source, async () => {
      const from = shiftDate(dateKey, -150);
      const res = await fetch(
        `https://fred.stlouisfed.org/graph/fredgraph.csv?id=${id}&cosd=${from}&coed=${dateKey}`,
        { signal: timed() },
      );
      if (!res.ok) throw new Error(`FRED ${id} HTTP ${res.status}`);
      const lines = (await res.text()).trim().split("\n").slice(1);
      return lines.flatMap((line) => {
        const [d, v] = line.split(",");
        const c = num(v);
        return d && c !== null ? [[d, c] as [string, number]] : [];
      });
    });
  }

  // 沪银连续：新浪内盘期货日K（全历史，取最后90日）
  add("nf_AG0", "新浪财经内盘期货日K", async () => {
    const rows = await fetchJsonpRows(
      "https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20_=/InnerFuturesNewService.getDailyKLine?symbol=AG0",
      timed(),
      sinaHeaders,
    );
    return rows.flatMap((r) => {
      const d = strField(r, "d");
      const c = num(strField(r, "c"));
      return d && c !== null ? [[d, c] as [string, number]] : [];
    });
  });

  await Promise.all(jobs);
  // 金银比近90日：伦敦金与伦敦银日K按日期对齐相除。
  const goldHist = out.get("hf_XAU");
  const silverHist = out.get("hf_XAG");
  if (goldHist && silverHist) {
    const silverByDate = new Map(silverHist.points);
    const ratioPoints = goldHist.points.flatMap(([d, g]) => {
      const sv = silverByDate.get(d);
      return sv
        ? [[d, Math.round((g / sv) * 100) / 100] as [string, number]]
        : [];
    });
    if (ratioPoints.length >= 2) {
      out.set("gs_ratio", {
        points: ratioPoints.slice(-90),
        source: "伦敦金÷伦敦银日K计算（新浪财经）",
      });
    }
  }
  return out;
}

/**
 * 小时图与一日分时。A股/美股有真 60 分钟K；港股与全球期货只有最近
 * 交易日/时段的分时数据，小时图由分时聚合、来源标注里说清；分时图用
 * 最近交易日分钟线（美股 5 分钟K，其 1 分钟K 为陈旧数据不用）。
 * VIX、沪金、沪银连续、上海银Ag(T+D)、美元指数无可靠小时/分时来源
 * （美元/人民币用腾讯外汇分钟线），保持无图并注明。
 * 时间戳为市场本地时间（A股/港股/期货北京时间，美股美东时间）。
 */
async function fetchIntradayHourly(
  dateKey: string,
  signal: AbortSignal,
): Promise<{
  hourly: Map<string, HistorySeries>;
  intraday: Map<string, HistorySeries>;
}> {
  const hourly = new Map<string, HistorySeries>();
  const intraday = new Map<string, HistorySeries>();
  const jobs: Array<Promise<void>> = [];
  const add =
    (map: Map<string, HistorySeries>, cap: number) =>
    (
      key: string,
      source: string,
      load: () => Promise<Array<[string, number]>>,
    ) => {
      jobs.push(
        load()
          .then((points) => {
            const byTs = new Map<string, number>();
            for (const [ts, c] of points) {
              if (
                /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(ts) &&
                ts.slice(0, 10) <= shiftDate(dateKey, 1) &&
                c > 0
              ) {
                byTs.set(ts, c);
              }
            }
            const valid = [...byTs.entries()]
              .sort((a, b) => a[0].localeCompare(b[0]))
              .slice(-cap);
            if (valid.length >= 2) map.set(key, { points: valid, source });
          })
          .catch(() => {
            // 单条曲线缺失不影响主数据
          }),
      );
    };
  const addHourly = add(hourly, 200);
  const addIntraday = add(intraday, 800);
  const sinaHeaders = { Referer: "https://finance.sina.com.cn" };
  const timed = () =>
    AbortSignal.any([signal, AbortSignal.timeout(25_000)]);

  // A股指数：小时=新浪 60分钟K（160 根 ≈ 40 个交易日）；分时=腾讯分钟线
  const aDefs: Array<[string, string]> = [
    ["s_sh000001", "sh000001"],
    ["s_sz399001", "sz399001"],
    ["s_sz399006", "sz399006"],
    ["s_sh000300", "sh000300"],
    ["s_sh000016", "sh000016"],
    ["s_sh000688", "sh000688"],
    ["s_sh000905", "sh000905"],
    ["s_sh000852", "sh000852"],
    ["s_bj899050", "bj899050"],
  ];
  for (const [key, symbol] of aDefs) {
    addHourly(key, "新浪财经60分钟K", async () => {
      const rows = await fetchJsonpRows(
        `https://quotes.sina.cn/cn/api/jsonp_v2.php/var%20_=/CN_MarketData.getKLineData?symbol=${symbol}&scale=60&ma=no&datalen=160`,
        timed(),
        sinaHeaders,
      );
      return rows.flatMap((r) => {
        const d = strField(r, "day");
        const c = num(strField(r, "close"));
        return d && c !== null ? [[d.slice(0, 16), c] as [string, number]] : [];
      });
    });
    addIntraday(key, "腾讯行情分时（最近交易日）", async () => {
      const m = await fetchTencentMinutes(symbol, timed());
      return m
        ? trimFlatTail(m.minutes).map(
            ([hhmm, c]) =>
              [
                `${m.date} ${hhmm.slice(0, 2)}:${hhmm.slice(2, 4)}`,
                c,
              ] as [string, number],
          )
        : [];
    });
  }

  // 美股指数与 IWM：小时=新浪 60分钟K（取最后 140 根）；分时=5分钟K 最近交易日
  const usDefs: Array<[string, string]> = [
    ["gb_inx", ".INX"],
    ["gb_dji", ".DJI"],
    ["gb_ixic", ".IXIC"],
    ["gb_ndx", ".NDX"],
    ["gb_iwm", "IWM"],
  ];
  for (const [key, symbol] of usDefs) {
    const loadMinK = async (type: number) => {
      const rows = await fetchJsonpRows(
        `https://stock.finance.sina.com.cn/usstock/api/jsonp_v2.php/var%20_=/US_MinKService.getMinK?symbol=${symbol}&type=${type}`,
        timed(),
        sinaHeaders,
      );
      return rows.flatMap((r) => {
        const d = strField(r, "d");
        const c = num(strField(r, "c"));
        return d && c !== null ? [[d.slice(0, 16), c] as [string, number]] : [];
      });
    };
    addHourly(key, "新浪财经美股60分钟K（美东时间）", async () =>
      (await loadMinK(60)).slice(-140),
    );
    addIntraday(
      key,
      "新浪财经美股5分钟K（最近交易日，美东时间）",
      async () => {
        const points = await loadMinK(5);
        const lastDate = points[points.length - 1]?.[0].slice(0, 10);
        return lastDate
          ? points.filter(([ts]) => ts.slice(0, 10) === lastDate)
          : [];
      },
    );
  }

  // 港股指数：腾讯最近交易日分时一次抓取，分时图用分钟线（截到 16:00 收盘），
  // 小时图按交易时段整点聚合（10:30/11:30/12:00/14:00/15:00/16:00）
  const hkDefs: Array<[string, string]> = [
    ["rt_hkHSI", "hkHSI"],
    ["rt_hkHSTECH", "hkHSTECH"],
    ["rt_hkHSCEI", "hkHSCEI"],
  ];
  for (const [key, symbol] of hkDefs) {
    const load = () => fetchTencentMinutes(symbol, timed());
    addIntraday(key, "腾讯行情分时（最近交易日）", async () => {
      const m = await load();
      return m
        ? trimFlatTail(m.minutes.filter(([hhmm]) => hhmm <= "1600")).map(
            ([hhmm, c]) =>
              [
                `${m.date} ${hhmm.slice(0, 2)}:${hhmm.slice(2, 4)}`,
                c,
              ] as [string, number],
          )
        : [];
    });
    addHourly(key, "腾讯行情分时聚合（最近交易日）", async () => {
      const m = await load();
      if (!m) return [];
      const marks = ["1030", "1130", "1200", "1400", "1500", "1600"];
      const points: Array<[string, number]> = [];
      let prev = "0929";
      for (const mark of marks) {
        const inWindow = m.minutes.filter(([t]) => t > prev && t <= mark);
        const last = inWindow[inWindow.length - 1];
        if (last) {
          points.push([
            `${m.date} ${mark.slice(0, 2)}:${mark.slice(2, 4)}`,
            last[1],
          ]);
        }
        prev = mark;
      }
      return points;
    });
  }

  // 伦敦金 / COMEX金 / 伦敦银 / COMEX银 / 纽约原油：新浪全球期货最近
  // 时段分时一次抓取，分时图用分钟线（抽稀），小时图按小时分桶聚合
  const futDefs: Array<[string, string]> = [
    ["hf_XAU", "XAU"],
    ["hf_GC", "GC"],
    ["hf_XAG", "XAG"],
    ["hf_SI", "SI"],
    ["hf_CL", "CL"],
  ];
  for (const [key, symbol] of futDefs) {
    const load = async (): Promise<Array<[string, number]>> => {
      const obj = await fetchJsonpObject(
        `https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20_=/GlobalFuturesService.getGlobalFuturesMinLine?symbol=${symbol}`,
        timed(),
        sinaHeaders,
      );
      const rows = obj?.["minLine_1d"];
      if (!Array.isArray(rows)) return [];
      // 行末元素为完整时间戳，[1] 为价格
      return rows.flatMap((row) => {
        if (!Array.isArray(row)) return [];
        const ts = row[row.length - 1];
        const c = num(typeof row[1] === "string" ? row[1] : null);
        return typeof ts === "string" &&
          /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(ts) &&
          c !== null
          ? [[ts.slice(0, 16), c] as [string, number]]
          : [];
      });
    };
    addIntraday(key, "新浪财经分时（最近交易时段）", async () =>
      capPoints(await load(), 360),
    );
    addHourly(key, "新浪财经分时聚合（最近交易时段）", async () => {
      const buckets = new Map<string, number>();
      for (const [ts, c] of await load()) buckets.set(ts.slice(0, 13), c);
      return [...buckets.entries()].map(
        ([hour, c]) => [hourEndLabel(hour), c] as [string, number],
      );
    });
  }

  // 美元/在岸人民币：腾讯外汇分钟线（当日 00:00 起），分时抽稀、
  // 小时按整点聚合。2026-12-26 实测 fxUSDCNY 返回当日分钟线，
  // 末点 6.6808 与新浪行情 6.6809 一致。
  const fxLoad = () => fetchTencentMinutes("fxUSDCNY", timed());
  addIntraday("fx_susdcny", "腾讯行情分时（当日）", async () => {
    const m = await fxLoad();
    return m
      ? capPoints(
          trimFlatTail(m.minutes).map(
            ([hhmm, c]) =>
              [
                `${m.date} ${hhmm.slice(0, 2)}:${hhmm.slice(2, 4)}`,
                c,
              ] as [string, number],
          ),
          360,
        )
      : [];
  });
  addHourly("fx_susdcny", "腾讯行情分时聚合（当日）", async () => {
    const m = await fxLoad();
    if (!m) return [];
    const buckets = new Map<string, number>();
    for (const [hhmm, c] of m.minutes) {
      buckets.set(`${m.date} ${hhmm.slice(0, 2)}`, c);
    }
    return [...buckets.entries()].map(
      ([hour, c]) => [hourEndLabel(hour), c] as [string, number],
    );
  });

  await Promise.all(jobs);
  // 金银比分时/小时：伦敦金与伦敦银同一时点相除（时点对齐才计算）。
  const ratioOf = (
    goldSeries: HistorySeries | undefined,
    silverSeries: HistorySeries | undefined,
  ): Array<[string, number]> => {
    if (!goldSeries || !silverSeries) return [];
    const silverByTs = new Map(silverSeries.points);
    return goldSeries.points.flatMap(([ts, g]) => {
      const sv = silverByTs.get(ts);
      return sv
        ? [[ts, Math.round((g / sv) * 100) / 100] as [string, number]]
        : [];
    });
  };
  const ratioIntraday = ratioOf(intraday.get("hf_XAU"), intraday.get("hf_XAG"));
  if (ratioIntraday.length >= 2) {
    intraday.set("gs_ratio", {
      points: ratioIntraday,
      source: "伦敦金÷伦敦银分时计算（新浪财经）",
    });
  }
  const ratioHourly = ratioOf(hourly.get("hf_XAU"), hourly.get("hf_XAG"));
  if (ratioHourly.length >= 2) {
    hourly.set("gs_ratio", {
      points: ratioHourly,
      source: "伦敦金÷伦敦银小时聚合计算（新浪财经）",
    });
  }
  return { hourly, intraday };
}

/** 腾讯最近交易日分钟线：{ date: "YYYY-MM-DD", minutes: [["HHMM", 价格]] } */
async function fetchTencentMinutes(
  symbol: string,
  signal: AbortSignal,
): Promise<{ date: string; minutes: Array<[string, number]> } | null> {
  const res = await fetch(
    `https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=${symbol}`,
    { signal },
  );
  if (!res.ok) throw new Error(`腾讯分时 HTTP ${res.status}`);
  const body = (await res.json()) as {
    data?: Record<string, { data?: { data?: unknown; date?: unknown } }>;
  };
  const inner = body.data?.[symbol]?.data;
  const rows = inner?.data;
  // 外汇代码的 date 带两位前缀（如 "2020261226"），取末 8 位日期。
  const rawDate = typeof inner?.date === "string" ? inner.date : null;
  const ymd =
    rawDate && /^\d{8,}$/.test(rawDate) ? rawDate.slice(-8) : null;
  if (!Array.isArray(rows) || !ymd) return null;
  const date = `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
  // 行格式 "HHMM 价格 量 额"
  const minutes = rows.flatMap((row) => {
    if (typeof row !== "string") return [];
    const [hhmm, price] = row.split(" ");
    const c = num(price);
    return hhmm && /^\d{4}$/.test(hhmm) && c !== null
      ? [[hhmm, c] as [string, number]]
      : [];
  });
  return minutes.length >= 2 ? { date, minutes } : null;
}

/**
 * 半日市/提前收盘时分时源会把收盘价平铺到正常收盘时刻，长平线会误导
 * 走势判断；尾部同价段超过 30 分钟时只保留其前 2 个点。
 */
function trimFlatTail<T extends [string, number]>(points: T[]): T[] {
  const last = points[points.length - 1];
  if (!last) return points;
  let i = points.length - 1;
  while (i > 0 && points[i - 1]?.[1] === last[1]) i--;
  return points.length - i > 30 ? points.slice(0, i + 2) : points;
}

/** 等距抽稀到至多 cap 个点，保留最后一个点。 */
function capPoints<T>(points: T[], cap: number): T[] {
  if (points.length <= cap) return points;
  const stride = Math.ceil(points.length / cap);
  const out = points.filter((_, i) => i % stride === 0);
  const last = points[points.length - 1];
  if (last !== undefined && out[out.length - 1] !== last) out.push(last);
  return out;
}

/** "2026-12-24 07" -> "2026-12-24 08:00"（小时桶结束时刻）。 */
function hourEndLabel(hour: string): string {
  const [date = "", hh = "0"] = hour.split(" ");
  const [y = 1970, m = 1, d = 1] = date.split("-").map(Number);
  const end = new Date(Date.UTC(y, m - 1, d, Number(hh) + 1));
  return `${end.toISOString().slice(0, 10)} ${end
    .toISOString()
    .slice(11, 16)}`;
}

/** 新浪 JSONP 对象响应：var _=({ ... }); */
async function fetchJsonpObject(
  url: string,
  signal: AbortSignal,
  headers: Record<string, string>,
): Promise<Record<string, unknown> | null> {
  const res = await fetch(url, { signal, headers });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  const start = text.indexOf("({");
  const end = text.lastIndexOf("})");
  if (start < 0 || end < 0) return null;
  const obj = JSON.parse(text.slice(start + 1, end + 1)) as unknown;
  return typeof obj === "object" && obj !== null && !Array.isArray(obj)
    ? (obj as Record<string, unknown>)
    : null;
}

/** 新浪 JSONP 数组响应：var _=([ {...}, ... ]); */
async function fetchJsonpRows(
  url: string,
  signal: AbortSignal,
  headers: Record<string, string>,
): Promise<Array<Record<string, unknown>>> {
  const res = await fetch(url, { signal, headers });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  const start = text.indexOf("([");
  const end = text.lastIndexOf("])");
  if (start < 0 || end < 0) return [];
  const rows = JSON.parse(text.slice(start + 1, end + 1)) as unknown;
  return Array.isArray(rows)
    ? rows.filter(
        (r): r is Record<string, unknown> =>
          typeof r === "object" && r !== null,
      )
    : [];
}

function strField(row: Record<string, unknown>, field: string): string | null {
  const v = row[field];
  return typeof v === "string" && v !== "" ? v : null;
}

// ---------- 加密货币 ----------

// Parsed locally so the code does not depend on how the tool client's
// content type is surfaced by the bundler.
const financeTickerContentSchema = z.object({
  instrument: z
    .object({
      symbol: z.string().nullable().optional(),
      currency: z.string().nullable().optional(),
      price: z.number().nullable().optional(),
      change: z.number().nullable().optional(),
      change_percent: z.number().nullable().optional(),
      as_of: z.string().nullable().optional(),
      market_cap: z.number().nullable().optional(),
      history: z
        .object({
          points: z.array(
            z.object({
              close: z.number().nullable().optional(),
              date: z.union([z.string(), z.number()]).nullable().optional(),
              time: z.union([z.string(), z.number()]).nullable().optional(),
              timestamp: z
                .union([z.string(), z.number()])
                .nullable()
                .optional(),
              as_of: z.string().nullable().optional(),
            }),
          ),
        })
        .optional(),
    })
    .nullable(),
});

async function fetchCrypto(ctx: Ctx): Promise<Quote[]> {
  const defs: Array<[string, string]> = [
    ["BTC-USD", "比特币 BTC"],
    ["ETH-USD", "以太坊 ETH"],
    ["SOL-USD", "Solana SOL"],
  ];
  const results = await Promise.all(
    defs.map(async ([symbol, name]): Promise<Quote | null> => {
      try {
        const { content } = await ctx.tool.finance_ticker(symbol, {
          interval: "1d",
        });
        const inst = financeTickerContentSchema.parse(content).instrument;
        if (!inst || inst.price === null || inst.price === undefined) return null;
        // The upstream resolver can map a symbol to a different instrument
        // (observed with DOGE-USD resolving to an ETP). Never display a
        // price under the wrong coin's name.
        const base = symbol.split("-")[0] ?? symbol;
        if (
          inst.symbol &&
          !inst.symbol.toUpperCase().includes(base.toUpperCase())
        ) {
          return null;
        }
        if (
          inst.currency &&
          !["USD", "USDT", "USDC"].includes(inst.currency.toUpperCase())
        ) {
          return null;
        }
        const closes = (inst.history?.points ?? [])
          .map((p) => p.close)
          .filter((v): v is number => typeof v === "number" && v > 0);
        // 带日期的历史点进走势图；上游没给日期时只留 sparkline，
        // 不按天数倒推伪造日期。
        const history: Array<[string, number]> = (
          inst.history?.points ?? []
        ).flatMap((p) => {
          const d = pointDateKey(p.date ?? p.time ?? p.timestamp ?? p.as_of);
          return d && typeof p.close === "number" && p.close > 0
            ? [[d, p.close] as [string, number]]
            : [];
        });
        const series = await fetchCryptoSeries(ctx, symbol).catch(() => ({
          hourly: [] as Array<[string, number]>,
          intraday: [] as Array<[string, number]>,
          intradaySource: null as string | null,
        }));
        return {
          key: symbol,
          name,
          price: inst.price,
          change: inst.change ?? null,
          changePct: inst.change_percent ?? null,
          unit: "美元",
          asOf: inst.as_of ?? null,
          extra: inst.market_cap
            ? fmtMarketCap(inst.market_cap, inst.price)
            : null,
          spark: closes.slice(-30),
          history: history.slice(-90),
          historySource: history.length >= 2 ? "加密货币交易所行情" : null,
          hourly: series.hourly,
          hourlySource:
            series.hourly.length >= 2
              ? "加密货币交易所行情（30分钟K聚合）"
              : null,
          intraday: series.intraday,
          intradaySource:
            series.intraday.length >= 2 ? series.intradaySource : null,
          source: "加密货币交易所行情",
        };
      } catch {
        return null;
      }
    }),
  );
  return results.filter((q): q is Quote => q !== null);
}

/**
 * 加密货币小时线与近24小时分时：finance_ticker 无 1h 间隔，小时线用
 * 30m 序列聚合；分时先试 1m 序列（近24小时抽稀），取不到时用 30m
 * 序列的最近24小时。点必须带时分且间距与间隔相符（上游若忽略间隔
 * 返回日线，整条丢弃，不拿日线冒充小时/分时图）。
 */
async function fetchCryptoSeries(
  ctx: Ctx,
  symbol: string,
): Promise<{
  hourly: Array<[string, number]>;
  intraday: Array<[string, number]>;
  intradaySource: string | null;
}> {
  const empty = { hourly: [], intraday: [], intradaySource: null };
  const loadPoints = async (interval: "30m" | "1m") => {
    const { content } = await ctx.tool.finance_ticker(symbol, { interval });
    const inst = financeTickerContentSchema.parse(content).instrument;
    if (!inst) return [];
    const base = symbol.split("-")[0] ?? symbol;
    if (
      inst.symbol &&
      !inst.symbol.toUpperCase().includes(base.toUpperCase())
    ) {
      return [];
    }
    if (
      inst.currency &&
      !["USD", "USDT", "USDC"].includes(inst.currency.toUpperCase())
    ) {
      return [];
    }
    return (inst.history?.points ?? [])
      .flatMap((p) => {
        const ts = pointTimestamp(p.date ?? p.time ?? p.timestamp ?? p.as_of);
        return ts && typeof p.close === "number" && p.close > 0
          ? [{ ts: ts.label, ms: ts.ms, close: p.close }]
          : [];
      })
      .sort((a, b) => a.ms - b.ms);
  };
  const medianGapMs = (points: Array<{ ms: number }>): number => {
    const gaps: number[] = [];
    for (let i = 1; i < points.length; i++) {
      const gap = (points[i]?.ms ?? 0) - (points[i - 1]?.ms ?? 0);
      if (gap > 0) gaps.push(gap);
    }
    gaps.sort((a, b) => a - b);
    return gaps[Math.floor(gaps.length / 2)] ?? 0;
  };

  const halfHour = await loadPoints("30m").catch(() => []);
  if (halfHour.length < 4 || medianGapMs(halfHour) > 3 * 60 * 60 * 1000) {
    return empty;
  }
  // 小时线：优先整点收盘；整点太少时按小时分桶取最后一点，标签用桶结束时刻。
  const onHour = halfHour.filter((p) => p.ts.endsWith(":00"));
  let hourly: Array<[string, number]>;
  if (onHour.length >= 8) {
    hourly = onHour.slice(-168).map((p) => [p.ts, p.close] as [string, number]);
  } else {
    const buckets = new Map<string, number>();
    for (const p of halfHour) buckets.set(p.ts.slice(0, 13), p.close);
    hourly = [...buckets.entries()]
      .slice(-168)
      .map(([hour, c]) => [hourEndLabel(hour), c] as [string, number]);
  }

  // 分时：1m 近24小时优先，30m 最近24小时兜底
  const lastMs = halfHour[halfHour.length - 1]?.ms ?? 0;
  let intraday: Array<[string, number]> = [];
  let intradaySource: string | null = null;
  const minute = await loadPoints("1m").catch(() => []);
  if (minute.length >= 60 && medianGapMs(minute) <= 5 * 60 * 1000) {
    const dayAgo = (minute[minute.length - 1]?.ms ?? 0) - 24 * 60 * 60 * 1000;
    const day = minute.filter((p) => p.ms >= dayAgo);
    if (day.length >= 60) {
      intraday = capPoints(
        day.map((p) => [p.ts, p.close] as [string, number]),
        720,
      );
      intradaySource = "加密货币交易所行情（近24小时分钟线）";
    }
  }
  if (intraday.length < 2) {
    const day = halfHour.filter((p) => p.ms >= lastMs - 24 * 60 * 60 * 1000);
    if (day.length >= 8) {
      intraday = day.map((p) => [p.ts, p.close] as [string, number]);
      intradaySource = "加密货币交易所行情（近24小时，30分钟K）";
    }
  }
  return { hourly, intraday, intradaySource };
}

/**
 * 历史点时间戳 -> 北京时间 "YYYY-MM-DD HH:mm" + epoch ms（算间距用）。
 * 带时区的字符串/epoch 按真实时刻换算；无时区的字符串按原样取时分；
 * 只有日期的点返回 null（不能进小时图）。
 */
function pointTimestamp(
  v: string | number | null | undefined,
): { label: string; ms: number } | null {
  if (typeof v === "number" && v > 0) {
    const ms = v > 1e12 ? v : v * 1000;
    return { label: formatShanghaiTs(new Date(ms)), ms };
  }
  if (typeof v === "string") {
    if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(v)) {
      if (/(Z|[+-]\d{2}:?\d{2})$/.test(v.trim())) {
        const ms = Date.parse(v);
        return Number.isNaN(ms)
          ? null
          : { label: formatShanghaiTs(new Date(ms)), ms };
      }
      const label = v.slice(0, 16).replace("T", " ");
      const ms = Date.parse(`${label.replace(" ", "T")}:00Z`);
      return Number.isNaN(ms) ? null : { label, ms };
    }
    const ms = Date.parse(v);
    if (!Number.isNaN(ms) && /\d{1,2}:\d{2}/.test(v)) {
      return { label: formatShanghaiTs(new Date(ms)), ms };
    }
  }
  return null;
}

function formatShanghaiTs(d: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}`;
}

// ---------- 美债收益率 (FRED) ----------

async function fetchUsBonds(dateKey: string, signal: AbortSignal) {
  const defs: Array<[string, string, number]> = [
    ["DGS3MO", "3个月", 0.25],
    ["DGS2", "2年期", 2],
    ["DGS5", "5年期", 5],
    ["DGS10", "10年期", 10],
    ["DGS30", "30年期", 30],
  ];
  const from = shiftDate(dateKey, -45);
  return Promise.all(
    defs.map(async ([id, tenor, years]) => {
      const url = `https://fred.stlouisfed.org/graph/fredgraph.csv?id=${id}&cosd=${from}&coed=${dateKey}`;
      const res = await fetch(url, { signal });
      if (!res.ok) throw new Error(`FRED ${id} HTTP ${res.status}`);
      const lines = (await res.text()).trim().split("\n").slice(1);
      const byDate = new Map<string, number>();
      for (const line of lines) {
        const [date, value] = line.split(",");
        const v = num(value);
        if (
          date &&
          /^\d{4}-\d{2}-\d{2}$/.test(date) &&
          date <= dateKey &&
          v !== null &&
          v > 0 &&
          v < 20
        ) {
          byDate.set(date, v);
        }
      }
      const points = [...byDate.entries()]
        .map(([date, value]) => ({ date, value }))
        .sort((a, b) => a.date.localeCompare(b.date));
      const last = points[points.length - 1];
      const prev = points[points.length - 2];
      return {
        tenor,
        years,
        yieldPct: last?.value ?? null,
        // Only call it a change when the previous observation is recent;
        // a jump across a long gap is not a daily move.
        bpChange:
          last && prev && prev.date >= shiftDate(last.date, -10)
            ? Math.round((last.value - prev.value) * 100)
            : null,
        asOf: last?.date ?? null,
      };
    }),
  );
}

// ---------- 重大事件 / 信号 / 中国国债 (web_search + inference) ----------

const briefSchema = z.object({
  summary: z
    .string()
    .describe("一句话总览，60字以内，概括今日全球市场主线"),
  events: z
    .array(
      z.object({
        title: z.string().describe("事件标题，20字以内"),
        detail: z.string().describe("一到两句说明，含关键数字"),
        sourceName: z.string().nullable().describe("来源媒体名，未知为 null"),
        sourceUrl: z
          .string()
          .nullable()
          .describe("只能原样复制材料中给出的 URL，没有则为 null"),
      }),
    )
    .max(6)
    .describe("全球金融重大事件，按重要性排序"),
  signals: z
    .array(z.string())
    .max(5)
    .describe("市场信号解读，每条一句话，结合给定行情数字"),
  watchNext: z.string().describe("接下来关注：一句话列出接下来1-3天关键变量，按美股、黄金、美债、白银、其他顺序排列"),
  cn10y: z
    .object({
      yieldPct: z.number().describe("中国10年期国债收益率，百分数值如 1.53"),
      asOf: z.string().nullable().describe("数据日期，如 2026-12-25，未知为 null"),
      note: z.string().nullable().describe("一句话背景，未知为 null"),
      sourceUrl: z.string().nullable().describe("材料中的来源 URL 或 null"),
    })
    .nullable()
    .describe("仅当材料中明确给出中国10年期国债收益率数值时填写，否则 null"),
});

const webSearchContentSchema = z.object({
  results: z.array(
    z.object({
      title: z.string(),
      url: z.string().nullable().optional(),
      source: z.string().nullable().optional(),
      snippet: z.string().nullable().optional(),
      date: z.string().nullable().optional(),
      published_at: z.string().nullable().optional(),
      publishedAt: z.string().nullable().optional(),
      published_date: z.string().nullable().optional(),
    }),
  ),
});

async function buildBrief(
  ctx: Ctx,
  data: {
    dateKey: string;
    aShares: Quote[];
    hk: Quote[];
    us: Quote[];
    crypto: Quote[];
    gold: Quote[];
    silver: Quote[];
    others: Quote[];
    usBonds: z.infer<typeof bondPointSchema>[];
  },
) {
  // 主流财经媒体优先：彭博社、华尔街日报、路透、金融时报、CNBC 与
  // 财新/第一财经等；取不到原文时保留其他可核实来源并标注实际出处，
  // 绝不把其他媒体的内容标成彭博/华尔街日报。
  const queries = [
    `S&P 500 Nasdaq Dow Jones US stocks Federal Reserve ${data.dateKey}`,
    `site:bloomberg.com markets stocks gold bonds silver economy ${data.dateKey}`,
    `site:wsj.com markets stocks economy Federal Reserve ${data.dateKey}`,
    `site:reuters.com markets stocks currencies commodities ${data.dateKey}`,
    `site:cnbc.com markets stocks economy ${data.dateKey}`,
    `site:ft.com markets economy stocks ${data.dateKey}`,
    `site:caixin.com OR site:yicai.com OR site:stcn.com A股 港股 市场 ${data.dateKey}`,
    `黄金 白银 金价 银价 金银比 价格 动态 ${data.dateKey}`,
    `比特币 以太坊 加密货币 价格 动态 ${data.dateKey}`,
    `中国10年期国债收益率 最新 ${data.dateKey}`,
  ];
  const searches = await Promise.all(
    queries.map((q) =>
      ctx.tool
        .web_search(q)
        .then((r) => webSearchContentSchema.parse(r.content).results)
        .catch(() => []),
    ),
  );
  const seen = new Set<string>();
  const material: Array<{ text: string; rank: number }> = [];
  const sourceByUrl = new Map<string, string | null>();
  for (const results of searches) {
    for (const r of results.slice(0, 5)) {
      const url = r.url ?? "";
      if (url && seen.has(url)) continue;
      // Drop results whose own date stamp is clearly not recent news, so
      // old articles are not presented as today's events.
      const stamp =
        r.date ?? r.published_at ?? r.publishedAt ?? r.published_date ?? null;
      if (stamp) {
        const t = Date.parse(stamp);
        if (!Number.isNaN(t)) {
          const stampKey = shanghaiDateKey(new Date(t));
          if (stampKey < shiftDate(data.dateKey, -7) || stampKey > shiftDate(data.dateKey, 1)) {
            continue;
          }
        }
      }
      const label = sourceLabel(url, r.source ?? null);
      if (url) {
        seen.add(url);
        sourceByUrl.set(url, label);
      }
      material.push({
        rank: mainstreamRank(url),
        text: `- [${label ?? "未知来源"}] ${r.title}\n  ${r.snippet ?? ""}\n  URL: ${url || "无"}`,
      });
    }
  }
  if (material.length === 0) throw new Error("新闻搜索无结果");
  // 主流财经媒体材料排前面；主流材料足够时只喂主流，取不到足够原文时
  // 才用其他可核实来源兜底，并在页脚如实注明。
  material.sort((a, b) => a.rank - b.rank);
  const mainstream = material.filter((m) => m.rank === 0);
  const mainstreamLimited = mainstream.length < 6;
  const materialText = (mainstreamLimited ? material : mainstream)
    .slice(0, 30)
    .map((m) => m.text)
    .join("\n");

  const quoteLine = (q: Quote) =>
    `${q.name} ${q.price ?? "—"}${q.unit} (${q.changePct === null ? "—" : `${q.changePct > 0 ? "+" : ""}${q.changePct}%`})`;
  // 行情材料按固定顺序喂给编辑：美股 → 黄金 → 美债 → 白银 → 其他。
  const marketLines = [
    ...data.us.map(quoteLine),
    ...data.gold.map(quoteLine),
    ...data.usBonds.map(
      (b) => `美国${b.tenor}国债收益率 ${b.yieldPct ?? "—"}%（${b.asOf ?? ""}）`,
    ),
    ...data.silver.map(quoteLine),
    ...data.crypto.map(quoteLine),
    ...data.aShares.map(quoteLine),
    ...data.hk.map(quoteLine),
    ...data.others.map(quoteLine),
  ].join("\n");

  const brief = await ctx.inference.complete(
    [
      `今天是 ${data.dateKey}（Asia/Shanghai）。你是一名财经日报编辑，读者定的固定顺序是：美股 → 黄金 → 美债 → 白银 → 其他（加密货币、A股、港股等）。summary、events、signals、watchNext 全部按这个顺序组织，A股与港股只作次要背景。`,
      ``,
      `【已核实的行情数据】`,
      marketLines,
      ``,
      `【新闻材料】`,
      materialText,
      ``,
      `要求：`,
      `1. 只使用上面给出的行情数字和新闻材料，不要引入材料之外的具体数字、日期或事件，尤其不要写材料中没有的百分比和基点数；材料互相矛盾时以行情数据为准。`,
      `2. summary 是一句话总览，按美股、黄金、美债、白银、其他的顺序点明今日主线，A股港股如提及放在最后。`,
      `3. events 只选近三天内发生或公布的全球金融重大事件（政策、宏观、市场异动），不要把旧闻当今日事件；排序严格按美股、黄金、美债、白银、其他（加密货币/A股/港股等）的顺序，A股/港股事件靠后且最多一条（除非确属全球重大）；每条 detail 含关键数字，sourceUrl 只能原样复制材料中的 URL。优先采用彭博社（Bloomberg）、华尔街日报（Wall Street Journal）、路透（Reuters）、金融时报（Financial Times）、CNBC、财新、第一财经、证券时报等主流财经媒体的材料；材料来自其他媒体时照实标注，绝不冒充主流媒体出处。`,
      `4. signals 是结合行情数字的信号解读（如股债背离、金银比变化、避险情绪、曲线形态），不要重复罗列涨跌；按美股、黄金、美债、白银、其他的顺序排列，第一条必须是美股相关信号。`,
      `5. cn10y 仅当新闻材料明确写出中国10年期国债收益率的具体数值时填写，并注明日期；不确定就填 null，绝不估算。`,
      `6. 全部使用简体中文。`,
    ].join("\n"),
    { schema: briefSchema, timeout_secs: 180 },
  );

  return validateBrief(brief, {
    dateKey: data.dateKey,
    materialText,
    marketText: marketLines,
    sourceByUrl,
    fallback: fallbackSummary(
      data.aShares,
      data.hk,
      data.us,
      data.crypto,
      data.gold,
      data.silver,
      data.usBonds,
    ),
    usBonds: data.usBonds,
    mainstreamLimited,
  });
}

const MAINSTREAM_SOURCES: Array<[string, string]> = [
  ["bloomberg.com", "彭博社 Bloomberg"],
  ["wsj.com", "华尔街日报 WSJ"],
  ["reuters.com", "路透 Reuters"],
  ["ft.com", "金融时报 FT"],
  ["cnbc.com", "CNBC"],
  ["caixin.com", "财新"],
  ["yicai.com", "第一财经"],
  ["stcn.com", "证券时报"],
  ["cnstock.com", "上海证券报"],
  ["xinhuanet.com", "新华社"],
  ["marketwatch.com", "MarketWatch"],
  ["barrons.com", "巴伦周刊 Barron's"],
  ["apnews.com", "美联社 AP"],
  ["nikkei.com", "日经新闻"],
  ["scmp.com", "南华早报"],
  ["cls.cn", "财联社"],
  ["wallstreetcn.com", "华尔街见闻"],
  ["21jingji.com", "21世纪经济报道"],
  ["thepaper.cn", "澎湃新闻"],
  ["eastmoney.com", "东方财富"],
  ["sina.com.cn", "新浪财经"],
  ["finance.sina", "新浪财经"],
];

/** 0 = 主流财经媒体，1 = 其他来源。 */
function mainstreamRank(url: string): number {
  const host = hostOf(url);
  return MAINSTREAM_SOURCES.some(([d]) => host.endsWith(d)) ? 0 : 1;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/**
 * 来源标注：已知媒体域名映射为媒体名；路透等通讯社经 TradingView
 * 转载的如实标注转载渠道；其余用检索给出的来源或域名，绝不冒充。
 */
function sourceLabel(url: string, raw: string | null): string | null {
  const host = hostOf(url);
  if (host.endsWith("tradingview.com") && url.includes("reuters.com")) {
    return "路透 Reuters（TradingView 转载）";
  }
  const known = MAINSTREAM_SOURCES.find(([d]) => host.endsWith(d));
  if (known) return known[1];
  return raw ?? (host || null);
}

type Brief = z.infer<typeof briefSchema>;

/**
 * Programmatic fact-check of the model-written brief. The prompt asks for
 * grounding, but only these checks enforce it:
 * - source URLs must be copied verbatim from the search material, and the
 *   source name comes from the material, not the model;
 * - every percent / basis-point figure in an event, signal, summary or
 *   watch-next line must appear in the material or the verified quotes
 *   (derived bond spreads allowed); lines that fail are dropped;
 * - the China 10Y yield must be traceable to a number in the material,
 *   with a real source URL and a recent date, or it is left blank.
 */
function validateBrief(
  brief: Brief,
  ctxData: {
    dateKey: string;
    materialText: string;
    marketText: string;
    sourceByUrl: Map<string, string | null>;
    fallback: string;
    usBonds: z.infer<typeof bondPointSchema>[];
    mainstreamLimited: boolean;
  },
): Brief & { notes: string[]; cn10yDropped: boolean } {
  const notes: string[] = [];
  // URL digits (article ids, dates in paths) are not evidence for a figure.
  const corpus = ctxData.materialText.replace(/https?:\/\/\S+/g, "");
  const allowed = collectNumbers(`${corpus}\n${ctxData.marketText}`);
  // Derived spreads between US tenors are legitimate signal figures.
  const yields = ctxData.usBonds
    .map((b) => b.yieldPct)
    .filter((v): v is number => v !== null);
  for (const a of yields) {
    for (const b of yields) allowed.push(Math.abs(a - b));
  }

  let cn10y = brief.cn10y;
  let cn10yDropped = false;
  if (cn10y) {
    const exact = numberAppears(corpus, cn10y.yieldPct);
    const rounded = numberAppears(
      corpus,
      Math.round(cn10y.yieldPct * 100) / 100,
    );
    const asOfOk =
      cn10y.asOf === null ||
      (/^\d{4}-\d{2}-\d{2}$/.test(cn10y.asOf) &&
        cn10y.asOf <= ctxData.dateKey &&
        cn10y.asOf >= shiftDate(ctxData.dateKey, -14));
    if (
      !(cn10y.yieldPct > 0.1 && cn10y.yieldPct < 10) ||
      !cn10y.sourceUrl ||
      !ctxData.sourceByUrl.has(cn10y.sourceUrl) ||
      !asOfOk ||
      (!exact && !rounded)
    ) {
      cn10y = null;
      cn10yDropped = true;
    } else if (!exact) {
      // Only the rounded figure is in the material; don't show extra
      // precision the source never stated.
      cn10y = { ...cn10y, yieldPct: Math.round(cn10y.yieldPct * 100) / 100 };
    }
  }
  if (cn10y) {
    const us10y = ctxData.usBonds.find((b) => b.tenor === "10年期")?.yieldPct;
    if (us10y != null) allowed.push(Math.abs(us10y - cn10y.yieldPct));
    allowed.push(cn10y.yieldPct);
  }

  const seenTitles = new Set<string>();
  const events = brief.events
    .filter((e) => {
      if (!e.title.trim() || !e.detail.trim()) return false;
      // 每条事件必须有可核实的来源链接，无来源不展示。
      if (!e.sourceUrl || !ctxData.sourceByUrl.has(e.sourceUrl)) return false;
      if (seenTitles.has(e.title)) return false;
      seenTitles.add(e.title);
      return unverifiedFigures(`${e.title} ${e.detail}`, allowed).length === 0;
    })
    .map((e) => ({
      ...e,
      sourceName: e.sourceUrl
        ? (ctxData.sourceByUrl.get(e.sourceUrl) ?? null)
        : null,
    }))
    // 固定顺序排序（美股→黄金→美债→白银→其他），主流媒体来源次之。
    .sort((a, b) => {
      const rank = (e: (typeof brief.events)[number]) =>
        categoryRank(`${e.title} ${e.detail}`);
      return (
        rank(a) - rank(b) ||
        mainstreamRank(a.sourceUrl ?? "") - mainstreamRank(b.sourceUrl ?? "")
      );
    });
  if (events.length < brief.events.length) {
    notes.push(
      `有 ${brief.events.length - events.length} 条事件因关键数字或来源无法核对，已剔除。`,
    );
  }
  if (ctxData.mainstreamLimited) {
    notes.push(
      "本期彭博社、华尔街日报等主流财经媒体原文检索有限，部分事件采用其他可核实来源并标注实际出处。",
    );
  }

  const signals = orderedByCategory(
    brief.signals.filter(
      (s) => s.trim() && unverifiedFigures(s, allowed).length === 0,
    ),
    (x) => x,
  );
  const summary =
    unverifiedFigures(brief.summary, allowed).length === 0
      ? brief.summary
      : ctxData.fallback;
  const watchNext =
    unverifiedFigures(brief.watchNext, allowed).length === 0
      ? brief.watchNext
      : "";

  return { summary, events, signals, watchNext, cn10y, notes, cn10yDropped };
}

function collectNumbers(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(/-?\d[\d,]*\.?\d*/g)) {
    const v = Number(m[0].replaceAll(",", ""));
    if (Number.isFinite(v)) out.push(Math.abs(v));
  }
  return out;
}

function numberAppears(text: string, value: number): boolean {
  return collectNumbers(text).some(
    (v) => Math.abs(v - Math.abs(value)) <= 0.0005,
  );
}

/**
 * Percent / basis-point / large-money figures in `text` that match nothing
 * in the allowed corpus. Structural figures are exempt: A-share price
 * limits (10%/20% next to 涨停/跌停) and standard policy-rate steps
 * (25/50/75/100bp next to 加息/降息/利率).
 */
function unverifiedFigures(text: string, allowed: number[]): string[] {
  const bad: string[] = [];
  const matches = (v: number) =>
    allowed.some((a) => Math.abs(a - Math.abs(v)) <= Math.max(0.06, Math.abs(v) * 0.002));
  for (const m of text.matchAll(/(-?\d+(?:\.\d+)?)\s*(%|百分点|个基点|bp)/gi)) {
    const v = Number(m[1]);
    const unit = m[2] ?? "";
    if (!Number.isFinite(v)) continue;
    if (
      (v === 10 || v === 20) &&
      unit === "%" &&
      (text.includes("涨停") || text.includes("跌停"))
    ) {
      continue;
    }
    if (
      (unit === "个基点" || unit.toLowerCase() === "bp") &&
      [25, 50, 75, 100].includes(Math.abs(v)) &&
      /加息|降息|利率/.test(text)
    ) {
      continue;
    }
    const ok =
      unit === "个基点" || unit.toLowerCase() === "bp"
        ? matches(v) || matches(v / 100)
        : matches(v);
    if (!ok) bad.push(m[0]);
  }
  for (const m of text.matchAll(/(\d+(?:\.\d+)?)\s*(亿美元|万亿元)/g)) {
    const v = Number(m[1]);
    if (Number.isFinite(v) && v >= 10 && !matches(v)) bad.push(m[0]);
  }
  return bad;
}

function fallbackSummary(
  aShares: Quote[],
  hk: Quote[],
  us: Quote[],
  crypto: Quote[],
  gold: Quote[],
  silver: Quote[],
  bonds: z.infer<typeof bondPointSchema>[],
): string {
  const part = (q: Quote | undefined) =>
    q && q.changePct !== null
      ? `${q.name}${q.changePct >= 0 ? "涨" : "跌"} ${Math.abs(q.changePct).toFixed(2)}%`
      : null;
  const us10y = bonds.find((b) => b.tenor === "10年期");
  // 固定顺序：美股 → 黄金 → 美债 → 白银 → 其他。
  const parts = [
    part(us[0]),
    part(us.find((q) => q.key === "gb_ixic")),
    part(gold[0]),
    us10y?.yieldPct ? `美债10年期收益率 ${us10y.yieldPct}%` : null,
    part(silver[0]),
    part(crypto[0]),
    part(aShares[0]),
    part(hk[0]),
  ].filter(Boolean);
  return parts.length ? `${parts.join("，")}。` : "行情数据更新中。";
}

// ---------- helpers ----------

function shanghaiDateKey(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

function shiftDate(dateKey: string, days: number): string {
  const [y = 1970, m = 1, d = 1] = dateKey.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + days));
  return date.toISOString().slice(0, 10);
}

function num(v: string | undefined | null): number | null {
  if (v === undefined || v === null || v.trim() === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function fmtNum(n: number | null): string {
  return n === null ? "—" : n.toLocaleString("zh-CN", { maximumFractionDigits: 2 });
}

/** 万元 -> 亿元/万亿元 */
function fmtYi(wan: number): string {
  const yi = wan / 10_000;
  return yi >= 10_000
    ? `${(yi / 10_000).toFixed(2)} 万亿元`
    : `${yi.toFixed(0)} 亿元`;
}

function fmtMarketCap(raw: number, price: number): string | null {
  // Upstream reports crypto market cap scaled by 1e6 (micro-USD). Only
  // show it when the implied coin supply is plausible; otherwise the
  // scaling assumption may be wrong and the figure would be fiction.
  const v = raw > 5e14 ? raw / 1e6 : raw;
  const impliedSupply = price > 0 ? v / price : 0;
  if (!(impliedSupply >= 1e6 && impliedSupply <= 5e11)) return null;
  if (v >= 1e12) return `市值 ${(v / 1e12).toFixed(2)} 万亿美元`;
  if (v >= 1e8) return `市值 ${(v / 1e8).toFixed(0)} 亿美元`;
  return `市值 ${v.toFixed(0)} 美元`;
}

/** 历史点的时间字段（ISO 字符串或秒/毫秒时间戳）-> YYYY-MM-DD，无则 null。 */
function pointDateKey(
  v: string | number | null | undefined,
): string | null {
  if (typeof v === "string") {
    const m = v.match(/^\d{4}-\d{2}-\d{2}/);
    if (m) return m[0];
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : shanghaiDateKey(new Date(t));
  }
  if (typeof v === "number" && v > 0) {
    const ms = v > 1e12 ? v : v * 1000;
    return shanghaiDateKey(new Date(ms));
  }
  return null;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
