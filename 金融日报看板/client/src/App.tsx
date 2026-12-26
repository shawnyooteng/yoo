import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshStatusLine, SafeAreaTopScrim } from "@hatch/space-sdk/client";
import { api, type ApiResponse } from "./api";

type Daily = ApiResponse<typeof api, "getDaily">;
type Payload = NonNullable<Daily["snapshot"]>["payload"];
type Quote = Payload["aShares"][number];
type FundFlowItem = Payload["fundFlows"]["items"][number];

// 全站固定顺序：美股 → 黄金 → 美债 → 白银 → 其他（加密货币/A股/港股/
// 其他市场）。导航、正文模块、速览、资金动向、昨日总结、事件信号一致。
const SECTIONS = [
  { id: "fund-flows", label: "资金动向" },
  { id: "prev-day", label: "昨日总结" },
  { id: "events", label: "重大事件" },
  { id: "us", label: "美股" },
  { id: "gold", label: "黄金" },
  { id: "bonds", label: "美债" },
  { id: "silver", label: "白银" },
  { id: "crypto", label: "加密货币" },
  { id: "a-shares", label: "A股" },
  { id: "hk", label: "港股" },
  { id: "others", label: "其他市场" },
  { id: "archive", label: "往期日报" },
] as const;

/**
 * 事件/信号类别排序：美股(0) → 黄金(1) → 美债(2) → 白银(3) →
 * 加密货币(4) → A股(5) → 港股(6) → 其他(7)。「美国国债」不能被
 * 美股类截走，故美股类只认美国股市/经济等说法。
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
/** 稳定排序：按固定类别顺序，其余保持原有相对顺序。 */
function orderedByCategory<T>(items: T[], text: (item: T) => string): T[] {
  return items
    .map((item, i) => ({ item, i, s: categoryRank(text(item)) }))
    .sort((a, b) => a.s - b.s || a.i - b.i)
    .map((x) => x.item);
}

export function App() {
  const queryClient = useQueryClient();
  const [selectedDate, setSelectedDate] = useState<string | undefined>(undefined);
  // Store only the key: the detail view derives the quote from the latest
  // payload, so a refresh that lands while it is open (e.g. backfilling
  // the intraday/hourly curves) updates it in place.
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const setSelectedQuote = (q: Quote | null) => setSelectedKey(q?.key ?? null);
  const [bondsOpen, setBondsOpen] = useState(false);
  const daily = useQuery({
    queryKey: ["daily", selectedDate ?? "latest"],
    queryFn: () => api.getDaily(selectedDate ? { date: selectedDate } : {}),
    // 页面打开期间只在下一个整点过后同步一次，与每小时整点更新对齐；
    // 北京时间整点与 UTC 整点是同一时刻，留 20 秒等整点抓取落库。
    refetchInterval: () => 3_600_000 - (Date.now() % 3_600_000) + 20_000,
  });
  const refresh = useMutation({
    mutationFn: () => api.refreshDaily({}),
    onError: () => {},
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["daily"] });
    },
  });

  // 全看板统一每小时整点更新一次，没有手动刷新按钮：打开页面时若
  // 本小时的整点更新还没落库（无本期、最新一期不是今天，或快照抓取
  // 时间早于本小时整点），补跑这一次整点更新；本小时已更新过则不再
  // 抓取。每个整点最多补跑一次，源站故障也不会循环重试，下一个
  // 整点再试。服务端 refreshDaily 同样按整点门控。
  const autoHour = useRef<number | null>(null);
  const data = daily.data;
  useEffect(() => {
    if (!data || refresh.isPending || selectedDate) return;
    const hourStart = Math.floor(Date.now() / 3_600_000) * 3_600_000;
    if (autoHour.current === hourStart) return;
    const latest = data.dates[0];
    const fetchedAt = data.snapshot?.payload.fetchedAt;
    const predatesHour =
      fetchedAt !== undefined &&
      new Date(fetchedAt).getTime() < hourStart;
    // 白银模块上线前的当日快照没有白银数据，补跑一次补齐。
    const silverMissing =
      data.snapshot?.dateKey === data.todayKey &&
      data.snapshot.payload.silver.length === 0;
    if (!latest || latest < data.todayKey || predatesHour || silverMissing) {
      autoHour.current = hourStart;
      refresh.mutate();
    }
  }, [data, refresh, selectedDate]);

  const snapshot = data?.snapshot ?? null;
  const payload = snapshot?.payload ?? null;
  // 旧期日报的美股指数存在 others 里，归档回看时仍归到美股板块。
  const legacyUsKeys = ["gb_inx", "gb_dji", "gb_ixic"];
  const usQuotes =
    payload && payload.us.length > 0
      ? payload.us
      : (payload?.others.filter((q) => legacyUsKeys.includes(q.key)) ?? []);
  const otherQuotes =
    payload?.others.filter((q) => !legacyUsKeys.includes(q.key)) ?? [];
  const isToday = snapshot !== null && data !== undefined && snapshot.dateKey === data.todayKey;
  const selectedQuote =
    payload && selectedKey
      ? ([
          ...usQuotes,
          ...payload.gold,
          ...payload.silver,
          ...payload.crypto,
          ...payload.aShares,
          ...payload.hk,
          ...otherQuotes,
        ].find((q) => q.key === selectedKey) ?? null)
      : null;

  // 重大资金动向与全看板同步，每小时整点更新一次：页面打开时先取
  // 本小时已抓取的那份（服务端按整点缓存，同一小时内不重复抓源），
  // 之后只在下一个整点过后自动同步一次；往期日报只看当期快照。
  const fundQuery = useQuery({
    queryKey: ["fund-flows"],
    queryFn: () => api.refreshFundFlows({}),
    enabled: payload !== null && isToday,
    // 北京时间整点与 UTC 整点是同一时刻，距下一整点 + 20 秒缓冲，
    // 等整点抓取落库后再同步。
    refetchInterval: () => 3_600_000 - (Date.now() % 3_600_000) + 20_000,
    staleTime: 30 * 60_000,
  });
  const fundFlows =
    isToday && fundQuery.data ? fundQuery.data.fundFlows : payload?.fundFlows;
  const flowsFor = (module: FundFlowItem["module"]) =>
    fundFlows?.items.filter((i) => i.module === module) ?? [];

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--ink-band)" />

      {/* Masthead: date, one-line summary, five-market strip */}
      <header className="bg-[var(--ink-band)] text-[var(--on-ink)]">
        <div className="mx-auto max-w-5xl px-4 pb-5 pt-4 sm:px-6">
          <p className="text-sm text-[var(--on-ink-dim)]">
            {payload ? formatDateCn(payload.dateKey) : "金融日报"}
            {payload && !isToday ? " · 往期" : ""}
          </p>

          {payload ? (
            <>
              <h1 className="font-serif-cn mt-3 text-2xl font-semibold leading-snug sm:text-[32px] sm:leading-[1.35]">
                {payload.summary}
              </h1>
              <TickerStrip
                payload={payload}
                onSelectQuote={setSelectedQuote}
                onSelectBonds={() => setBondsOpen(true)}
              />
              <p className="mt-3 text-xs text-[var(--on-ink-dim)]">
                数据更新于 {formatTimeCn(payload.fetchedAt)}（北京时间）· 每小时整点自动更新，重大资金动向同步每小时更新一次 ·
                绿涨红跌 · 点任意指标看分时/小时/日线/月线走势，日线月线回溯开盘以来，可拖动缩放 · 休市市场为最近交易日数据
              </p>
            </>
          ) : (
            <div className="py-8">
              <h1 className="font-serif-cn text-2xl font-semibold">今日日报准备中</h1>
              <p className="mt-2 text-sm text-[var(--on-ink-dim)]">
                {refresh.isPending || daily.isPending
                  ? "正在按美股、黄金、美债、白银、其他的顺序抓取行情，并整理重大事件，通常需要一分钟左右。"
                  : "还没有日报数据，将在整点自动生成今天这一期。"}
              </p>
            </div>
          )}
          <RefreshStatusLine
            status={data?.status}
            mutation={refresh}
            locale="zh-CN"
            text={{
              refreshing: "正在更新行情与事件…",
              updated: "已更新 {time}",
              lastUpdated: "上次更新 {time}",
              failed: "更新失败，显示的是上次成功的数据。",
              slow: "更新耗时较长，仍在继续…",
            }}
            className="mt-2 text-xs text-[var(--on-ink-dim)]"
          />
        </div>
      </header>

      {payload && (
        <>
          <nav
            aria-label="板块导航"
            className="sticky top-0 z-10 border-b border-[var(--border)] bg-[var(--bg)]/95 backdrop-blur"
          >
            <div className="mx-auto flex max-w-5xl flex-wrap gap-1 px-4 py-2 sm:px-6">
              {SECTIONS.map((s) => (
                <a
                  key={s.id}
                  href={`#${s.id}`}
                  className="rounded-full px-3 py-1.5 text-sm font-medium text-[var(--dim)] hover:text-[var(--text)]"
                >
                  {s.label}
                </a>
              ))}
            </div>
          </nav>

          <main className="mx-auto max-w-5xl px-4 pb-10 sm:px-6">
            <FundFlowSection fundFlows={fundFlows} isToday={isToday} />
            <PrevDaySummarySection payload={payload} dates={data?.dates ?? []} />
            <EventsSection payload={payload} />
            <QuoteSection
              id="us"
              title="美股指数"
              subtitle="标普500 · 道琼斯 · 纳斯达克综合/100 · 罗素2000 · VIX"
              quotes={usQuotes}
              flowItems={flowsFor("us")}
              onSelect={setSelectedQuote}
            />
            <QuoteSection
              id="gold"
              title="黄金"
              subtitle="伦敦金 · COMEX 期货 · 沪金 Au99.99"
              quotes={payload.gold}
              flowItems={flowsFor("gold")}
              metal
              onSelect={setSelectedQuote}
            />
            <BondsSection payload={payload} flowItems={flowsFor("bonds")} onOpen={() => setBondsOpen(true)} />
            <QuoteSection
              id="silver"
              title="白银"
              subtitle="伦敦银 · COMEX 期货 · 沪银连续 · 上海银 Ag(T+D) · 金银比"
              quotes={payload.silver}
              flowItems={flowsFor("silver")}
              metal
              onSelect={setSelectedQuote}
            />
            <QuoteSection
              id="crypto"
              title="加密货币"
              subtitle="24 小时交易，价格为美元"
              quotes={payload.crypto}
              flowItems={flowsFor("crypto")}
              onSelect={setSelectedQuote}
            />
            <QuoteSection
              id="a-shares"
              title="A股"
              subtitle="上证 · 深证 · 创业板 · 沪深300 · 上证50 · 科创50 · 中证500/1000 · 北证50"
              quotes={payload.aShares}
              flowItems={flowsFor("aShares")}
              onSelect={setSelectedQuote}
            />
            <QuoteSection
              id="hk"
              title="港股"
              subtitle="恒生指数 · 恒生科技 · 国企指数"
              quotes={payload.hk}
              flowItems={flowsFor("hk")}
              onSelect={setSelectedQuote}
            />
            <QuoteSection
              id="others"
              title="其他市场信号"
              subtitle="原油 · 汇率 · 美元指数"
              quotes={otherQuotes}
              flowItems={flowsFor("others")}
              onSelect={setSelectedQuote}
            />
            <ArchiveSection
              dates={data?.dates ?? []}
              current={snapshot?.dateKey}
              todayKey={data?.todayKey}
              onPick={(d) => {
                setSelectedDate(d === data?.dates[0] ? undefined : d);
                window.scrollTo({ top: 0 });
              }}
            />
            <footer className="mt-10 border-t border-[var(--border)] pt-4 text-xs leading-relaxed text-[var(--dim)]">
              <p>
                行情来源（按美股、黄金、美债、白银、其他顺序）：新浪财经（美股指数/黄金/白银/原油/汇率/A股/港股，金银比为伦敦金÷伦敦银计算值）、加密货币交易所行情、美联储
                FRED（美债收益率，有数日滞后，见标注日期）；走势曲线含分时、小时线、开盘/上市以来日线与月线（分时与小时线为数据源公开可得的最长范围，起止日期见详情；新浪/腾讯分钟线与日K/月K、FRED
                序列、Coinbase K线，来源见详情；个别指标无可靠长周期来源时如实注明），点击卡片查看走势与概率预测，曲线可拖动平移、滚轮或双指缩放，悬停查看每个点的数值。重大事件优先取自彭博社、华尔街日报、路透、金融时报、CNBC、财新、第一财经等主流财经媒体，取不到原文时采用其他可核实来源并标注实际出处，每条附来源链接。每项行情标注自身数据日期，休市期间保持最近交易日数值不变。全看板每小时整点自动更新一次。重大资金动向与每模块主力资金走向：A股为东方财富主力净流入（沪深两市大单+超大单净额）分时累计——数据商按单笔金额估算、非交易所官方数据，拆单会影响统计，仅供方向参考，港股为港股通南向净买入日度数据，美股/黄金/美债/白银/原油/美元指数为 CFTC COT 非商业净持仓周变化按合约乘数与现价折算（周度口径，非日度净流入），加密货币为 DefiLlama 美元稳定币总市值增减；各模块标注口径与来源，取不到可靠数据的如实注明、不估算。重大资金动向每小时整点更新一次（页面打开时整点后自动同步），新出现重大异动会横幅提醒。
              </p>
              {payload.notes.map((n) => (
                <p key={n} className="mt-1">
                  {n}
                </p>
              ))}
              <p className="mt-1">本看板仅供信息参考，不构成投资建议。</p>
            </footer>
          </main>
        </>
      )}
      {selectedQuote && (
        <QuoteDetail
          quote={selectedQuote}
          refreshing={refresh.isPending}
          onClose={() => setSelectedQuote(null)}
        />
      )}
      {bondsOpen && payload && (
        <BondsDetail payload={payload} onClose={() => setBondsOpen(false)} />
      )}
    </div>
  );
}

// ---------- masthead ticker strip ----------

function TickerStrip({
  payload,
  onSelectQuote,
  onSelectBonds,
}: {
  payload: Payload;
  onSelectQuote: (q: Quote) => void;
  onSelectBonds: () => void;
}) {
  const us10y = payload.bonds.us.find((b) => b.tenor === "10年期");
  const usQuote = (key: string) =>
    payload.us.find((q) => q.key === key) ??
    payload.others.find((q) => q.key === key);
  // 顶部速览固定顺序：美股（标普/纳指）→ 黄金 → 美债 → 白银 → 其他（比特币）。
  const items: Array<{
    label: string;
    value: string;
    pct: number | null;
    suffix: string;
    quote?: Quote;
    bonds?: boolean;
  }> = [
    stripItem("标普500", usQuote("gb_inx") ?? payload.us[0]),
    stripItem("纳斯达克综合", usQuote("gb_ixic")),
    stripItem("伦敦金", payload.gold[0]),
    {
      label: "美债10年期",
      value: us10y?.yieldPct != null ? `${us10y.yieldPct.toFixed(2)}%` : "—",
      pct: null,
      suffix: [
        us10y?.bpChange != null
          ? `${us10y.bpChange > 0 ? "+" : ""}${us10y.bpChange}bp`
          : null,
        us10y?.asOf ? `${us10y.asOf.slice(5).replace("-", "月")}日数据` : null,
      ]
        .filter(Boolean)
        .join(" · "),
      bonds: true,
    },
    stripItem("伦敦银", payload.silver[0]),
    stripItem("比特币", payload.crypto[0]),
  ];
  return (
    <div className="mt-4 grid grid-cols-6 gap-2 border-t border-white/15 pt-4 max-[560px]:grid-cols-3">
      {items.map((item) => (
        <button
          key={item.label}
          type="button"
          aria-label={`查看${item.label}走势`}
          onClick={() => {
            if (item.bonds) onSelectBonds();
            else if (item.quote) onSelectQuote(item.quote);
          }}
          className="min-w-0 rounded-lg px-1 py-1 text-left transition-colors hover:bg-white/10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white/60"
        >
          <span className="block truncate text-xs text-[var(--on-ink-dim)]">
            {item.label}
          </span>
          <span className="tnum block truncate text-base font-semibold sm:text-lg">
            {item.value}
          </span>
          <span className={`tnum block text-xs font-medium ${pctClass(item.pct)}`}>
            {item.pct !== null ? formatPct(item.pct) : item.suffix || "—"}
          </span>
        </button>
      ))}
    </div>
  );
}

function stripItem(label: string, q: Quote | undefined) {
  return {
    label,
    value: q?.price != null ? formatPrice(q.price) : "—",
    pct: q?.changePct ?? null,
    suffix: "",
    quote: q,
  };
}

// ---------- sections ----------

function SectionShell({
  id,
  title,
  subtitle,
  children,
}: {
  id: string;
  title: string;
  subtitle?: string;
  children: React.ReactNode;
}) {
  return (
    <section id={id} className="scroll-mt-16 pt-8">
      <div className="flex flex-wrap items-baseline gap-x-3">
        <h2 className="font-serif-cn text-xl font-semibold">{title}</h2>
        {subtitle && <p className="text-xs text-[var(--dim)]">{subtitle}</p>}
      </div>
      <div className="mt-3">{children}</div>
    </section>
  );
}

// ---------- 重大资金入场/撤出 + 每模块主力资金走向 ----------

const FLOW_MODULE_LABELS: Record<FundFlowItem["module"], string> = {
  us: "美股",
  gold: "黄金",
  bonds: "美债与利率",
  silver: "白银",
  crypto: "加密货币",
  aShares: "A股",
  hk: "港股",
  others: "其他市场",
};

/**
 * 口径文案显示：旧期快照里「即时更新」类旧说法统一换成整点口径，
 * 与全看板每小时整点更新一次一致；新快照服务端已直接写新文案。
 */
function caliberText(item: FundFlowItem): string {
  return item.caliber
    .replace(
      "分时累计，交易时段即时更新（延迟行情源）",
      "分时累计，本看板每小时整点抓取一次（延迟行情源）",
    )
    .replace("盘中无可靠公开即时净买入数据", "盘中无可靠公开净买入数据");
}

/**
 * 主力资金通俗说明（常显注明）：这个数字到底是什么、能不能当真金白银看。
 * 按 key 匹配，COT 持仓类按 kind 兜底；旧期快照同样生效。
 */
function flowExplainer(item: FundFlowItem): string {
  switch (item.key) {
    case "a-main":
      return "两市主力资金＝沪市＋深市超大单与大单的买入减卖出净额：正数是大资金净买入，负数是净卖出。它是数据商按单笔成交金额划分估算的，不是交易所官方数据；大资金把大单拆小会影响统计，只能看方向参考，不能当精确账目。";
    case "hk-south":
      return "南向资金＝内地资金经港股通（沪＋深）净买入港股的金额，为互联互通日度披露口径，收盘后更新，盘中不披露。";
    case "silver-cot":
      return "这是机构（非商业）在 COMEX 白银期货的净持仓一周变化，按每手 5000 盎司与现价折算，反映机构方向偏好，不是当天真金白银的流入流出；白银 ETF 持仓无稳定免费公开源，不在此估算。";
    case "crypto-stable":
      return "稳定币总市值增加≈有美元资金增发入场、减少≈赎回撤出，是链上资金进出的近似指标，不是某个交易所的净流入。";
    default:
      return item.kind === "position"
        ? "这是机构（非商业）期货净持仓的一周变化，按合约乘数与现价折算成金额，反映机构方向偏好，不是当天真金白银的流入流出。"
        : "口径见下行标注，取不到可靠数据时不估算。";
  }
}

function FlowExplainerNote({ item }: { item: FundFlowItem }) {
  return (
    <p className="mt-1.5 rounded-[calc(var(--radius)*0.66)] bg-[var(--bg)] px-3 py-2 text-xs leading-relaxed text-[var(--dim)]">
      <span className="font-semibold text-[var(--text)]">说明：</span>
      {flowExplainer(item)}
    </p>
  );
}

function flowDirection(item: FundFlowItem): { word: string; up: boolean | null } {
  if (item.netAmount === null) return { word: "暂无数据", up: null };
  if (item.netAmount === 0) return { word: "基本持平", up: null };
  const up = item.netAmount > 0;
  const word =
    item.kind === "netflow"
      ? up
        ? "净流入"
        : "净流出"
      : item.kind === "position"
        ? up
          ? "机构净增持"
          : "机构净减持"
        : up
          ? "资金入场（增发）"
          : "资金撤出（赎回）";
  return { word, up };
}

function formatFlowAmount(item: FundFlowItem): string {
  if (item.netAmount === null) return "—";
  const cur =
    item.currency === "CNY" ? "元" : item.currency === "HKD" ? "港元" : "美元";
  const v = Math.abs(item.netAmount);
  return v >= 10_000
    ? `${(v / 10_000).toFixed(2)} 万亿${cur}`
    : `${v.toFixed(1)} 亿${cur}`;
}

function FlowSparkline({ item }: { item: FundFlowItem }) {
  const values = item.trend.map((p) => p[1]);
  if (values.length < 2) return null;
  const w = 132;
  const h = 38;
  const min = Math.min(0, ...values);
  const max = Math.max(0, ...values);
  const span = max - min || 1;
  const x = (i: number) => (i / (values.length - 1)) * (w - 4) + 2;
  const y = (v: number) => h - 3 - ((v - min) / span) * (h - 6);
  const up = (item.netAmount ?? 0) >= 0;
  const color = up ? "var(--up)" : "var(--down)";
  const points = values.map((v, i) => `${x(i)},${y(v)}`).join(" ");
  const last = values[values.length - 1] ?? 0;
  return (
    <svg
      viewBox={`0 0 ${w} ${h}`}
      className="h-[38px] w-[132px] shrink-0"
      role="img"
      aria-label={`${item.label}${item.trendLabel}`}
    >
      <line
        x1="0"
        x2={w}
        y1={y(0)}
        y2={y(0)}
        stroke="var(--border)"
        strokeDasharray="3 3"
      />
      <polyline
        points={points}
        fill="none"
        stroke={color}
        strokeWidth="1.8"
        strokeLinejoin="round"
        strokeLinecap="round"
      />
      <circle cx={x(values.length - 1)} cy={y(last)} r="2.6" fill={color} />
    </svg>
  );
}

function FlowDirectionPill({ item }: { item: FundFlowItem }) {
  const { word, up } = flowDirection(item);
  return (
    <span
      className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-semibold ${
        up === null ? "text-[var(--dim)]" : up ? "text-[var(--up)]" : "text-[var(--down)]"
      }`}
      style={{
        background:
          up === null
            ? "color-mix(in srgb, var(--dim) 12%, transparent)"
            : up
              ? "color-mix(in srgb, var(--up) 12%, transparent)"
              : "color-mix(in srgb, var(--down) 12%, transparent)",
      }}
    >
      {up === null ? word : `${up ? "↑" : "↓"} ${word}`}
    </span>
  );
}

/** 每个模块顶部的主力资金走向条：方向、金额、趋势小图、口径与来源。 */
function FundFlowStrip({ items }: { items: FundFlowItem[] }) {
  if (items.length === 0) {
    return (
      <div className="mb-3 rounded-[var(--radius)] border border-dashed border-[var(--border)] bg-[var(--surface)] px-4 py-3 text-sm text-[var(--dim)]">
        主力资金走向：暂无可靠主力资金数据（本期尚未抓取），将在下一个整点自动重试，不估算。
      </div>
    );
  }
  return (
    <div className="mb-3 divide-y divide-[var(--border)] rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)]">
      {items.map((item) => (
        <div key={item.key} className="px-4 py-3">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <div className="min-w-0">
              <p className="text-sm font-semibold">
                主力资金走向 · {item.label}
                {item.level === "major" && (
                  <span className="ml-2 rounded-full bg-[var(--accent)] px-2 py-0.5 text-xs font-semibold text-[var(--on-accent)]">
                    重大异动
                  </span>
                )}
                {item.level === "notable" && (
                  <span className="ml-2 rounded-full px-2 py-0.5 text-xs font-semibold text-[var(--gold)] ring-1 ring-[var(--gold)]">
                    显著异动
                  </span>
                )}
              </p>
              <p className="mt-0.5 text-xs text-[var(--dim)]">
                {item.periodLabel}
                {item.asOf ? ` · 数据 ${item.asOf}` : ""}
              </p>
            </div>
            <div className="ml-auto flex items-center gap-3">
              <FlowSparkline item={item} />
              <div className="text-right">
                <FlowDirectionPill item={item} />
                <p
                  className={`tnum mt-1 text-xl font-semibold leading-none ${
                    item.netAmount === null
                      ? "text-[var(--dim)]"
                      : item.netAmount >= 0
                        ? "text-[var(--up)]"
                        : "text-[var(--down)]"
                  }`}
                >
                  {formatFlowAmount(item)}
                </p>
              </div>
            </div>
          </div>
          {item.detail && (
            <p className="tnum mt-1.5 text-xs text-[var(--dim)]">{item.detail}</p>
          )}
          {item.note && (
            <p className="mt-1.5 text-xs text-[var(--gold)]">{item.note}</p>
          )}
          <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
            {item.trend.length >= 2 ? `小图：${item.trendLabel}。` : ""}
            口径：{caliberText(item)} 来源：{item.source}。
          </p>
          <FlowExplainerNote item={item} />
        </div>
      ))}
    </div>
  );
}

/**
 * 顶部资金动向区：只列达到重大/显著阈值的资金入场与撤出；每小时
 * 整点更新一次，页面打开时整点后自动同步，新出现重大异动时弹横幅提醒。
 */
function FundFlowSection({
  fundFlows,
  isToday,
}: {
  fundFlows: Payload["fundFlows"] | undefined;
  isToday: boolean;
}) {
  const items = fundFlows?.items ?? [];
  // 固定顺序：美股 → 黄金 → 美债 → 白银 → 加密货币 → A股 → 港股 → 其他；
  // 同组内重大在前、金额大在前。
  const moduleRank: Record<FundFlowItem["module"], number> = {
    us: 0,
    gold: 1,
    bonds: 2,
    silver: 3,
    crypto: 4,
    aShares: 5,
    hk: 6,
    others: 7,
  };
  const alerts = items
    .filter((i) => i.level === "major" || i.level === "notable")
    .sort((a, b) => {
      const rank = (i: FundFlowItem) => (i.level === "major" ? 0 : 1);
      return (
        moduleRank[a.module] - moduleRank[b.module] ||
        rank(a) - rank(b) ||
        Math.abs(b.netAmount ?? 0) - Math.abs(a.netAmount ?? 0)
      );
    });
  const majorKeys = alerts
    .filter((i) => i.level === "major")
    .map((i) => `${i.key}:${(i.netAmount ?? 0) >= 0 ? "in" : "out"}`);
  const seenMajor = useRef<string[] | null>(null);
  const [newAlerts, setNewAlerts] = useState<FundFlowItem[]>([]);
  const majorSig = majorKeys.join(",");
  useEffect(() => {
    if (!isToday) return;
    if (seenMajor.current === null) {
      seenMajor.current = majorKeys;
      return;
    }
    const fresh = alerts.filter(
      (i) =>
        i.level === "major" &&
        !seenMajor.current?.includes(
          `${i.key}:${(i.netAmount ?? 0) >= 0 ? "in" : "out"}`,
        ),
    );
    seenMajor.current = majorKeys;
    if (fresh.length > 0) setNewAlerts(fresh);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [majorSig, isToday]);

  return (
    <SectionShell
      id="fund-flows"
      title="重大资金动向"
      subtitle={
        isToday
          ? "监控资金入场与撤出 · 每小时整点更新一次"
          : "往期日报的资金动向快照"
      }
    >
      {newAlerts.length > 0 && (
        <div
          role="alert"
          className="mb-3 flex items-start gap-3 rounded-[var(--radius)] border border-[var(--gold)] bg-[var(--surface)] px-4 py-3"
        >
          <p className="min-w-0 flex-1 text-sm leading-relaxed">
            <span className="font-semibold">新重大资金异动：</span>
            {newAlerts
              .map(
                (i) =>
                  `${FLOW_MODULE_LABELS[i.module]}${i.label}${flowDirection(i).word} ${formatFlowAmount(i)}`,
              )
              .join("；")}
          </p>
          <button
            type="button"
            aria-label="关闭资金异动提醒"
            onClick={() => setNewAlerts([])}
            className="shrink-0 rounded-full px-3 py-1 text-sm font-medium text-[var(--dim)] ring-1 ring-[var(--border)]"
          >
            知道了
          </button>
        </div>
      )}
      <p className="mb-3 text-xs text-[var(--dim)]">
        {fundFlows?.fetchedAt
          ? `资金数据更新于 ${formatTimeCn(fundFlows.fetchedAt)}（北京时间）`
          : "资金数据尚未抓取"}
        {isToday
          ? " · 每小时整点更新一次 · A股主力资金为交易时段分时累计"
          : ""}
      </p>
      {items.length === 0 ? (
        <p className="rounded-[var(--radius)] bg-[var(--surface)] p-4 text-sm text-[var(--dim)]">
          {isToday
            ? "本期尚未抓取资金动向，将在整点自动生成；各模块主力资金走向见下方各板块顶部。"
            : "本期未抓取资金动向；各模块主力资金走向见下方各板块顶部。"}
        </p>
      ) : alerts.length === 0 ? (
        <p className="rounded-[var(--radius)] bg-[var(--surface)] p-4 text-sm leading-relaxed text-[var(--dim)]">
          当前暂无达到重大阈值的资金入场或撤出（机构持仓周变化折算重大线：
          美股 40–60亿、黄金 30亿、美债 80亿、白银 10亿美元；稳定币近7日增减
          10亿美元、A股两市主力净额 300亿元、南向净买入 50亿港元，口径见各模块）。各模块主力资金走向见下方各板块顶部。
        </p>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {alerts.map((item) => (
            <article
              key={item.key}
              className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4"
            >
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs font-medium text-[var(--dim)]">
                  {FLOW_MODULE_LABELS[item.module]} · {item.label}
                </p>
                <span
                  className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-semibold ${
                    item.level === "major"
                      ? "bg-[var(--accent)] text-[var(--on-accent)]"
                      : "text-[var(--gold)] ring-1 ring-[var(--gold)]"
                  }`}
                >
                  {item.level === "major" ? "重大异动" : "显著异动"}
                </span>
              </div>
              <div className="mt-2 flex items-center gap-2">
                <FlowDirectionPill item={item} />
                <p
                  className={`tnum text-2xl font-semibold leading-none ${
                    (item.netAmount ?? 0) >= 0
                      ? "text-[var(--up)]"
                      : "text-[var(--down)]"
                  }`}
                >
                  {formatFlowAmount(item)}
                </p>
              </div>
              <p className="tnum mt-2 text-xs leading-relaxed text-[var(--dim)]">
                {item.periodLabel}
                {item.asOf ? ` · 数据 ${item.asOf}` : ""}
                {item.detail ? ` · ${item.detail}` : ""}
              </p>
              <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
                口径：{caliberText(item)} 来源：{item.source}。
              </p>
              <FlowExplainerNote item={item} />
            </article>
          ))}
        </div>
      )}
    </SectionShell>
  );
}

// ---------- 昨日金融总结（每期日报包含上一期总结） ----------

type PrevSummary = NonNullable<Payload["prevDaySummary"]>;

/** 旧期快照没有存昨日总结时，由上一期日报的真实数据现场派生。 */
function derivePrevSummary(prev: Payload): PrevSummary {
  const quoteLine = (q: Quote | undefined) =>
    q && q.price !== null
      ? `${q.name} ${formatPrice(q.price)}${q.unit}${
          q.changePct !== null ? `（${formatPct(q.changePct)}）` : ""
        }`
      : null;
  const group = (label: string, quotes: Quote[], keys: string[]) => {
    const picked = keys
      .map((k) => quotes.find((q) => q.key === k))
      .filter((q): q is Quote => q !== undefined);
    const lines = picked.map(quoteLine).filter(Boolean);
    const asOfDate = picked[0]?.asOf?.match(
      /^\d{4}-(\d{2})-(\d{2})(?: (\d{2}):\d{2})?/,
    );
    return lines.length
      ? {
          label,
          detail:
            lines.join(" · ") +
            (asOfDate
              ? asOfDate[3] !== undefined && Number(asOfDate[3]) < 12
              ? `（北京时间${Number(asOfDate[1])}月${Number(asOfDate[2])}日凌晨收盘）`
              : `（数据 ${Number(asOfDate[1])}月${Number(asOfDate[2])}日）`
              : ""),
          pct: picked[0]?.changePct ?? null,
        }
      : null;
  };
  const markets: PrevSummary["markets"] = [];
  const usQuotes =
    prev.us.length > 0
      ? prev.us
      : prev.others.filter((q) =>
          ["gb_inx", "gb_dji", "gb_ixic"].includes(q.key),
        );
  // 固定顺序：美股 → 黄金 → 美债 → 白银 → 加密货币 → A股 → 港股。
  for (const g of [
    group("美股", usQuotes, ["gb_inx", "gb_ixic", "gb_dji"]),
    group("黄金", prev.gold, ["hf_XAU"]),
  ]) {
    if (g) markets.push(g);
  }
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
  if (bondParts.length) {
    markets.push({
      label: "美债与利率",
      detail:
        bondParts.join(" · ") +
        (us10y?.asOf ? `（美债数据 ${us10y.asOf.slice(5).replace("-", "月")}日）` : ""),
      pct: null,
    });
  }
  for (const g of [
    group("白银", prev.silver, ["hf_XAG", "gs_ratio"]),
    group("加密货币", prev.crypto, prev.crypto.slice(0, 2).map((q) => q.key)),
    group("A股", prev.aShares, [
      "s_sh000001",
      "s_sz399001",
      "s_sz399006",
      "s_sh000300",
    ]),
    group("港股", prev.hk, ["rt_hkHSI", "rt_hkHSTECH"]),
  ]) {
    if (g) markets.push(g);
  }
  const flowModuleRank: Record<FundFlowItem["module"], number> = {
    us: 0, gold: 1, bonds: 2, silver: 3, crypto: 4, aShares: 5, hk: 6, others: 7,
  };
  const flowItems = prev.fundFlows.items
    .filter((i) => i.netAmount !== null)
    .sort((a, b) => flowModuleRank[a.module] - flowModuleRank[b.module]);
  return {
    dateKey: prev.dateKey,
    markets,
    events: orderedByCategory(prev.events, (e) => `${e.title} ${e.detail}`)
      .slice(0, 5)
      .map((e) => ({ title: e.title, sourceName: e.sourceName })),
    flows:
      flowItems.length > 0
        ? flowItems.map((i) => ({
            label: i.label,
            detail: `${flowDirection(i).word} ${formatFlowAmount(i)}（${i.periodLabel}${i.asOf ? `，数据 ${i.asOf}` : ""}）`,
            up: i.netAmount === null ? null : i.netAmount >= 0,
          }))
        : [{ label: "资金流向", detail: "该期未记录资金流向数据。", up: null }],
    signals: orderedByCategory(prev.signals, (x) => x).slice(0, 4),
  };
}

function PrevDaySummarySection({
  payload,
  dates,
}: {
  payload: Payload;
  dates: string[];
}) {
  const stored = payload.prevDaySummary;
  const prevDate = dates.filter((d) => d < payload.dateKey).sort().pop();
  const prevQuery = useQuery({
    queryKey: ["daily", prevDate ?? "none"],
    queryFn: () => api.getDaily({ date: prevDate }),
    enabled: !stored && prevDate !== undefined,
  });
  const derived =
    !stored && prevQuery.data?.snapshot
      ? derivePrevSummary(prevQuery.data.snapshot.payload)
      : null;
  // 首期日报没有上一期可总结：用本期收录的最近交易日真实数据生成
  // 「上一交易日金融总结」并明示，下一期起自动改为昨日日报总结。
  const selfDerived =
    !stored && !derived && !prevDate
      ? {
          ...derivePrevSummary(payload),
          dateKey:
            payload.aShares[0]?.asOf?.slice(0, 10) ?? payload.dateKey,
        }
      : null;
  const rawSummary = stored ?? derived ?? selfDerived;
  // 固定顺序：美股 → 黄金 → 美债 → 白银 → 加密货币 → A股 → 港股 → 其他。
  // 旧期存量总结的「国债与利率」标签与新「美债与利率」同级。
  const marketRank: Record<string, number> = {
    美股: 0, 黄金: 1, 美债与利率: 2, 国债与利率: 2, 白银: 3, 加密货币: 4, A股: 5, 港股: 6,
  };
  const flowLabelRank = (label: string) =>
    /标普|纳斯达克/.test(label) ? 0
    : /黄金/.test(label) ? 1
    : /美债/.test(label) ? 2
    : /白银/.test(label) ? 3
    : /稳定币/.test(label) ? 4
    : /两市/.test(label) ? 5
    : /南向/.test(label) ? 6
    : /原油|美元指数/.test(label) ? 7
    : 8;
  const summary = rawSummary
    ? {
        ...rawSummary,
        markets: [...rawSummary.markets].sort(
          (a, b) => (marketRank[a.label] ?? 9) - (marketRank[b.label] ?? 9),
        ),
        events: orderedByCategory(rawSummary.events, (e) => e.title),
        flows: [...rawSummary.flows].sort(
          (a, b) => flowLabelRank(a.label) - flowLabelRank(b.label),
        ),
        signals: orderedByCategory(rawSummary.signals, (x) => x),
      }
    : null;
  const isYesterday =
    summary !== null &&
    Math.round(
      (Date.parse(`${payload.dateKey}T00:00:00Z`) -
        Date.parse(`${summary.dateKey}T00:00:00Z`)) /
        86_400_000,
    ) === 1;
  const title = summary
    ? selfDerived
      ? `上一交易日金融总结 · ${formatDateCn(summary.dateKey)}`
      : `${isYesterday ? "昨日" : "上一期"}金融总结 · ${formatDateCn(summary.dateKey)}`
    : "昨日金融总结";
  return (
    <SectionShell
      id="prev-day"
      title={title}
      subtitle={
        selfDerived
          ? "主要市场涨跌 · 重大事件 · 资金流向 · 关键信号（本期为首期日报，基于本期收录的最近交易日真实数据，各市场休市日期不同已逐项标注；下一期起为昨日日报总结）"
          : "主要市场涨跌 · 重大事件 · 资金流向 · 关键信号（基于上一期日报真实数据，各市场数据日期逐项标注）"
      }
    >
      {!summary ? (
        <p className="rounded-[var(--radius)] bg-[var(--surface)] p-4 text-sm leading-relaxed text-[var(--dim)]">
          正在整理上一期金融总结…
        </p>
      ) : (
        <div className="grid gap-3 lg:grid-cols-2">
          <div className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4">
            <h3 className="text-sm font-semibold">主要市场涨跌</h3>
            <ul className="mt-2 space-y-1.5">
              {summary.markets.map((m) => (
                <li key={m.label} className="flex gap-2 text-sm leading-relaxed">
                  <span className="w-20 shrink-0 font-medium text-[var(--dim)]">
                    {m.label}
                  </span>
                  <span
                    className={`tnum min-w-0 ${m.pct === null ? "" : pctClass(m.pct)}`}
                  >
                    {m.detail}
                  </span>
                </li>
              ))}
            </ul>
          </div>
          <div className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4">
            <h3 className="text-sm font-semibold">重大事件</h3>
            {summary.events.length === 0 ? (
              <p className="mt-2 text-sm text-[var(--dim)]">该期未记录重大事件。</p>
            ) : (
              <ol className="mt-2 list-decimal space-y-1.5 pl-5 text-sm leading-relaxed">
                {summary.events.map((e, i) => (
                  <li key={`${e.title}-${i}`}>
                    {e.title}
                    {e.sourceName && (
                      <span className="text-[var(--dim)]">（{e.sourceName}）</span>
                    )}
                  </li>
                ))}
              </ol>
            )}
          </div>
          <div className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4">
            <h3 className="text-sm font-semibold">资金流向</h3>
            <ul className="mt-2 space-y-1.5">
              {summary.flows.map((f) => (
                <li key={f.label} className="flex gap-2 text-sm leading-relaxed">
                  <span className="w-36 shrink-0 font-medium text-[var(--dim)]">
                    {f.label}
                  </span>
                  <span
                    className={`tnum min-w-0 ${
                      f.up === null
                        ? "text-[var(--dim)]"
                        : f.up
                          ? "text-[var(--up)]"
                          : "text-[var(--down)]"
                    }`}
                  >
                    {f.detail}
                  </span>
                </li>
              ))}
            </ul>
          </div>
          <div className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4">
            <h3 className="text-sm font-semibold">关键信号</h3>
            {summary.signals.length === 0 ? (
              <p className="mt-2 text-sm text-[var(--dim)]">该期未记录市场信号。</p>
            ) : (
              <ul className="mt-2 list-disc space-y-1.5 pl-5 text-sm leading-relaxed">
                {summary.signals.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </SectionShell>
  );
}

function EventsSection({ payload }: { payload: Payload }) {
  return (
    <SectionShell id="events" title="重大事件与信号">
      {payload.events.length === 0 && payload.signals.length === 0 ? (
        <p className="rounded-[var(--radius)] bg-[var(--surface)] p-4 text-sm text-[var(--dim)]">
          本期事件整理暂未成功，行情数据不受影响；将在下一个整点自动重试。
        </p>
      ) : (
        <div className="grid gap-6 lg:grid-cols-[1.6fr_1fr]">
          <ol className="space-y-4">
            {orderedByCategory(payload.events, (e) => `${e.title} ${e.detail}`).map((e, i) => (
              <li key={`${e.title}-${i}`} className="flex gap-3">
                <span className="tnum mt-0.5 text-sm font-semibold text-[var(--dim)]">
                  {String(i + 1).padStart(2, "0")}
                </span>
                <div>
                  <h3 className="font-medium leading-snug">{e.title}</h3>
                  <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
                    {e.detail}
                  </p>
                  {e.sourceUrl ? (
                    <a
                      href={e.sourceUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="mt-1.5 inline-flex items-center gap-1 rounded-full bg-[var(--surface)] px-2.5 py-1 text-xs font-medium text-[var(--dim)] ring-1 ring-[var(--border)] hover:text-[var(--text)]"
                    >
                      来源：{e.sourceName ?? "原文链接"} ↗
                    </a>
                  ) : (
                    e.sourceName && (
                      <span className="mt-1.5 inline-block rounded-full bg-[var(--surface)] px-2.5 py-1 text-xs font-medium text-[var(--dim)] ring-1 ring-[var(--border)]">
                        来源：{e.sourceName}
                      </span>
                    )
                  )}
                </div>
              </li>
            ))}
          </ol>
          <div>
            {payload.signals.length > 0 && (
              <>
                <h3 className="text-sm font-semibold">市场信号</h3>
                <ul className="mt-2 space-y-2">
                  {orderedByCategory(payload.signals, (x) => x).map((s) => (
                    <li
                      key={s}
                      className="rounded-[var(--radius)] bg-[var(--surface)] p-3 text-sm leading-relaxed"
                    >
                      {s}
                    </li>
                  ))}
                </ul>
              </>
            )}
            {payload.watchNext && (
              <>
                <h3 className="mt-5 text-sm font-semibold">接下来关注</h3>
                <p className="mt-2 rounded-[var(--radius)] bg-[var(--surface)] p-3 text-sm leading-relaxed">
                  {payload.watchNext}
                </p>
              </>
            )}
          </div>
        </div>
      )}
    </SectionShell>
  );
}

function QuoteSection({
  id,
  title,
  subtitle,
  quotes,
  flowItems,
  metal = false,
  onSelect,
}: {
  id: string;
  title: string;
  subtitle: string;
  quotes: Quote[];
  flowItems: FundFlowItem[];
  metal?: boolean;
  onSelect: (q: Quote) => void;
}) {
  return (
    <SectionShell id={id} title={title} subtitle={subtitle}>
      <FundFlowStrip items={flowItems} />
      {quotes.length === 0 ? (
        <p className="rounded-[var(--radius)] bg-[var(--surface)] p-4 text-sm text-[var(--dim)]">
          本期未取到该板块行情，将在下一个整点自动重试。
        </p>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {quotes.map((q) => {
            const hasTrend = trendPoints(q).length >= 2;
            return (
              <article
                key={q.key}
                className="group relative rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4 shadow-[0_1px_2px_rgba(16,24,32,0.05)] transition-shadow hover:shadow-[0_4px_16px_rgba(16,24,32,0.10)]"
              >
                <button
                  type="button"
                  aria-label={`查看${q.name}走势`}
                  onClick={() => onSelect(q)}
                  className="absolute inset-0 z-10 rounded-[var(--radius)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
                />
                <div className="flex items-start justify-between gap-2">
                  <h3
                    className={`text-sm font-medium ${metal ? "text-[var(--gold)]" : ""}`}
                  >
                    {q.name}
                  </h3>
                  {q.changePct !== null && (
                    <span
                      className={`tnum shrink-0 rounded-full px-2 py-0.5 text-xs font-semibold ${pctClass(q.changePct)}`}
                      style={{
                        background:
                          q.changePct === 0
                            ? "color-mix(in srgb, var(--dim) 12%, transparent)"
                            : q.changePct > 0
                              ? "color-mix(in srgb, var(--up) 12%, transparent)"
                              : "color-mix(in srgb, var(--down) 12%, transparent)",
                      }}
                    >
                      {formatPct(q.changePct)}
                    </span>
                  )}
                </div>
                <p className="tnum mt-1 text-[26px] font-semibold leading-tight">
                  {q.price != null ? formatPrice(q.price) : "—"}
                  {q.unit && (
                    <span className="ml-1 text-xs font-normal text-[var(--dim)]">
                      {q.unit}
                    </span>
                  )}
                  {q.change !== null && (
                    <span className={`ml-2 text-sm font-medium ${pctClass(q.changePct)}`}>
                      {q.change > 0 ? "+" : ""}
                      {formatPrice(q.change)}
                    </span>
                  )}
                </p>
                {hasTrend ? (
                  <Sparkline
                    values={trendPoints(q).slice(-30).map((p) => p.c)}
                    up={rangeChangePct(trendPoints(q).slice(-30)) >= 0}
                  />
                ) : (
                  <div className="flex h-10 items-center text-xs text-[var(--dim)]">
                    暂无历史曲线
                  </div>
                )}
                <div className="mt-2 flex items-end justify-between gap-2">
                  <p className="min-w-0 text-xs text-[var(--dim)]">
                    {[q.extra, q.asOf ? `数据 ${formatAsOf(q.asOf)}` : null]
                      .filter(Boolean)
                      .join(" · ") || " "}
                  </p>
                  <span className="shrink-0 text-xs font-medium text-[var(--dim)] group-hover:text-[var(--text)]">
                    {q.intraday.length >= 2 && q.hourly.length >= 2
                      ? "分时 · 日线 · 月线 ›"
                      : q.hourly.length >= 2
                        ? "小时图 ›"
                        : hasTrend
                          ? "走势 ›"
                          : "详情 ›"}
                  </span>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </SectionShell>
  );
}

function BondsSection({ payload, flowItems, onOpen }: { payload: Payload; flowItems: FundFlowItem[]; onOpen: () => void }) {
  const { us, cn10y } = payload.bonds;
  const us10y = us.find((b) => b.tenor === "10年期");
  const us2y = us.find((b) => b.tenor === "2年期");
  const spread2s10s =
    us10y?.yieldPct != null && us2y?.yieldPct != null
      ? Math.round((us10y.yieldPct - us2y.yieldPct) * 100)
      : null;
  const cnUsSpread =
    cn10y && us10y?.yieldPct != null
      ? Math.round((cn10y.yieldPct - us10y.yieldPct) * 100)
      : null;
  return (
    <SectionShell
      id="bonds"
      title="美债与利率"
      subtitle="美国国债收益率曲线 · 中国10年期"
    >
      <FundFlowStrip items={flowItems} />
      <div className="grid gap-3 lg:grid-cols-[1.5fr_1fr]">
        <div className="group relative rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4">
          <button
            type="button"
            aria-label="查看美国国债收益率曲线详情"
            onClick={onOpen}
            className="absolute inset-0 z-10 rounded-[var(--radius)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
          />
          <YieldCurve points={us} />
          <div className="mt-3 grid grid-cols-5 gap-2 max-[560px]:grid-cols-3">
            {us.map((b) => (
              <div key={b.tenor}>
                <p className="text-xs text-[var(--dim)]">{b.tenor}</p>
                <p className="tnum text-base font-semibold">
                  {b.yieldPct != null ? `${b.yieldPct.toFixed(2)}%` : "—"}
                </p>
                <p
                  className={`tnum text-xs ${b.bpChange === null || b.bpChange === 0 ? "text-[var(--dim)]" : b.bpChange > 0 ? "text-[var(--up)]" : "text-[var(--down)]"}`}
                >
                  {b.bpChange !== null
                    ? `${b.bpChange > 0 ? "+" : ""}${b.bpChange}bp`
                    : "—"}
                </p>
              </div>
            ))}
          </div>
          <p className="mt-3 text-xs text-[var(--dim)]">
            {spread2s10s !== null && (
              <>2年–10年利差 {spread2s10s > 0 ? "+" : ""}{spread2s10s}bp · </>
            )}
            美债数据截至 {us10y?.asOf ?? "—"}（FRED 发布有滞后）·{" "}
            <span className="font-medium group-hover:text-[var(--text)]">点击曲线看详情 ›</span>
          </p>
        </div>
        <div className="rounded-[var(--radius)] bg-[var(--surface)] p-4">
          <h3 className="text-sm font-medium">中国10年期国债收益率</h3>
          {cn10y ? (
            <>
              <p className="tnum mt-1 text-[26px] font-semibold leading-tight">
                {cn10y.yieldPct.toFixed(2)}%
              </p>
              {cnUsSpread !== null && (
                <p className="tnum mt-0.5 text-sm text-[var(--dim)]">
                  中美10年期利差 {cnUsSpread}bp
                </p>
              )}
              {cn10y.note && (
                <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">
                  {cn10y.note}
                </p>
              )}
              <p className="mt-2 text-xs text-[var(--dim)]">
                {cn10y.asOf ? `数据 ${cn10y.asOf}` : "新闻检索整理"}
                {cn10y.sourceUrl && (
                  <>
                    {" · "}
                    <a
                      href={cn10y.sourceUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="font-medium underline decoration-dotted underline-offset-4"
                    >
                      来源
                    </a>
                  </>
                )}
              </p>
            </>
          ) : (
            <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">
              本期新闻材料未给出明确的中国10年期国债收益率数值，为避免估算暂不展示；下次更新会重新检索。
            </p>
          )}
        </div>
      </div>
    </SectionShell>
  );
}

function ArchiveSection({
  dates,
  current,
  todayKey,
  onPick,
}: {
  dates: string[];
  current: string | undefined;
  todayKey: string | undefined;
  onPick: (date: string) => void;
}) {
  if (dates.length <= 1) {
    return (
      <SectionShell id="archive" title="往期日报">
        <p className="text-sm text-[var(--dim)]">
          从今天起每天保存一期，之后可以在这里回看往期日报。
        </p>
      </SectionShell>
    );
  }
  return (
    <SectionShell id="archive" title="往期日报" subtitle="点击查看该期完整看板">
      <div className="flex flex-wrap gap-2">
        {dates.map((d) => (
          <button
            key={d}
            type="button"
            aria-label={`查看 ${d} 日报`}
            aria-pressed={d === current}
            onClick={() => onPick(d)}
            className={`tnum rounded-full px-3.5 py-1.5 text-sm font-medium ${
              d === current
                ? "bg-[var(--accent)] text-[var(--on-accent)]"
                : "bg-[var(--surface)] text-[var(--dim)]"
            }`}
          >
            {d.slice(5).replace("-", "月")}日{d === todayKey ? " · 今日" : ""}
          </button>
        ))}
      </div>
    </SectionShell>
  );
}

// ---------- 走势详情（点击卡片/曲线打开） ----------

type TrendPoint = { d: string | null; c: number };

/** 走势点：优先带日期的近90日历史；旧期快照只有 sparkline 时用它（无日期）。 */
function trendPoints(q: Quote): TrendPoint[] {
  if (q.history.length >= 2) return q.history.map(([d, c]) => ({ d, c }));
  return q.spark.map((c) => ({ d: null, c }));
}

function rangeChangePct(points: TrendPoint[]): number {
  const first = points[0]?.c;
  const last = points[points.length - 1]?.c;
  if (!first || last === undefined) return 0;
  return ((last - first) / first) * 100;
}

function DetailSheet({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
    };
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-50" role="dialog" aria-modal="true" aria-label={title}>
      <button
        type="button"
        aria-label="关闭详情"
        onClick={onClose}
        className="absolute inset-0 h-full w-full bg-black/50"
      />
      <div className="absolute inset-x-0 bottom-0 max-h-[92dvh] overflow-y-auto rounded-t-2xl bg-[var(--surface)] px-4 pb-safe pt-3 shadow-xl sm:inset-x-auto sm:left-1/2 sm:top-1/2 sm:bottom-auto sm:w-[min(680px,calc(100vw-2rem))] sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-2xl sm:px-6 sm:pb-6">
        <div className="mx-auto mb-2 h-1 w-10 rounded-full bg-[var(--border)] sm:hidden" />
        <div className="flex items-start justify-between gap-3">
          <h2 className="font-serif-cn text-xl font-semibold leading-snug">{title}</h2>
          <button
            type="button"
            aria-label="关闭"
            onClick={onClose}
            className="shrink-0 rounded-full bg-[var(--bg)] px-3 py-1 text-sm font-medium text-[var(--dim)]"
          >
            关闭
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

const DAILY_RANGES = [
  { label: "近1月", days: 31 },
  { label: "近3月", days: 92 },
  { label: "近1年", days: 366 },
  { label: "近3年", days: 1098 },
  { label: "全部", days: 0 },
] as const;

const HOURLY_RANGES = [
  { label: "近1月", days: 31 },
  { label: "近3月", days: 92 },
  { label: "近1年", days: 366 },
  { label: "全部可得", days: 0 },
] as const;

const INTRADAY_RANGES = [
  { label: "一日", days: 1 },
  { label: "近5日", days: 5 },
  { label: "全部可得", days: 0 },
] as const;

const MONTHLY_RANGES = [
  { label: "近5年", months: 60 },
  { label: "近10年", months: 120 },
  { label: "全部", months: 0 },
] as const;

type DetailTab = "intraday" | "hourly" | "daily" | "monthly";
type LabelMode = "time" | "day" | "month";
/** 图表可视窗口在当前序列中的下标区间 [start, end)；null 为全部显示。 */
type ViewWin = { start: number; end: number };

/** 走势点时间标签：小时点 "12月25日 15:00"，日点 "12月25日"。 */
function formatPointLabel(d: string): string {
  const [date = "", time] = d.split(" ");
  return time ? `${formatDateShort(date)} ${time}` : formatDateShort(date);
}

/** 详情读数标签：日线/月线带年份，长周期不混淆。 */
function formatDetailLabel(d: string, mode: LabelMode): string {
  if (mode === "time") {
    const [date = "", time] = d.split(" ");
    const [y = "", m = "1", day = "1"] = date.split("-");
    return time
      ? `${y}年${Number(m)}月${Number(day)}日 ${time}`
      : formatPointLabel(d);
  }
  const [y = "", m = "1", day = "1"] = d.split("-");
  return mode === "month"
    ? `${y}年${Number(m)}月`
    : `${y}年${Number(m)}月${Number(day)}日`;
}

/**
 * 长周期序列末端与卡片现价对齐：同日/同月用现价替换末点，行情日期更新
 * 时补一点。偏离过大（>35%）说明序列与标的不符，不合并。
 */
function mergeLivePrice(
  points: TrendPoint[],
  quote: Quote,
  mode: "day" | "month",
): TrendPoint[] {
  const last = points[points.length - 1];
  const asOfDate = quote.asOf?.match(/^\d{4}-\d{2}-\d{2}/)?.[0];
  if (!last?.d || quote.price === null || !asOfDate) return points;
  if (Math.abs(quote.price / last.c - 1) > 0.35) return points;
  if (mode === "month") {
    return asOfDate.slice(0, 7) === last.d.slice(0, 7)
      ? [...points.slice(0, -1), { d: last.d, c: quote.price }]
      : points;
  }
  if (last.d === asOfDate) {
    return [...points.slice(0, -1), { d: asOfDate, c: quote.price }];
  }
  return asOfDate > last.d ? [...points, { d: asOfDate, c: quote.price }] : points;
}

function QuoteDetail({
  quote,
  refreshing,
  onClose,
}: {
  quote: Quote;
  /** A backfill refresh is in flight; missing curves may appear shortly. */
  refreshing: boolean;
  onClose: () => void;
}) {
  const all = trendPoints(quote);
  // 长周期（开盘以来日线/月线 + 可得最长的分时/小时线）打开详情时按需
  // 抓取，缓存一小时；加载中先用快照里的一日分时/小时线与近90日日线。
  const longQuery = useQuery({
    queryKey: ["longHistory", quote.key],
    queryFn: () => api.getLongHistory({ key: quote.key }),
    staleTime: 60 * 60 * 1000,
    retry: 1,
  });
  const long = longQuery.data;
  const intradayAll: TrendPoint[] =
    long && long.minute.length >= 2
      ? long.minute.map(([d, c]) => ({ d, c }))
      : quote.intraday.map(([d, c]) => ({ d, c }));
  const hourlyAll: TrendPoint[] =
    long && long.hourly.length >= 2
      ? long.hourly.map(([d, c]) => ({ d, c }))
      : quote.hourly.map(([d, c]) => ({ d, c }));
  const hasIntraday = intradayAll.length >= 2;
  const hasHourly = hourlyAll.length >= 2;
  const dailyAll: TrendPoint[] =
    long && long.daily.length >= 2
      ? mergeLivePrice(
          long.daily.map(([d, c]) => ({ d, c })),
          quote,
          "day",
        )
      : all;
  const monthlyAll: TrendPoint[] =
    long && long.monthly.length >= 2
      ? mergeLivePrice(
          long.monthly.map(([d, c]) => ({ d, c })),
          quote,
          "month",
        )
      : [];

  const [tab, setTab] = useState<DetailTab>(
    hasIntraday ? "intraday" : hasHourly ? "hourly" : "daily",
  );
  const [tabTouched, setTabTouched] = useState(false);
  // Curves backfilled by a refresh while the sheet is open: jump to the
  // intraday view the user would have landed on, unless they already
  // picked a range themselves.
  useEffect(() => {
    if (!tabTouched && (hasIntraday || hasHourly)) {
      setTab(hasIntraday ? "intraday" : "hourly");
    }
  }, [tabTouched, hasIntraday, hasHourly]);
  const [dailyDays, setDailyDays] = useState<number>(0);
  const [hourlyDays, setHourlyDays] = useState<number>(0);
  const [intradayDays, setIntradayDays] = useState<number>(1);
  const [monthlyMonths, setMonthlyMonths] = useState<number>(0);
  const [scrub, setScrub] = useState<number | null>(null);
  const [win, setWin] = useState<ViewWin | null>(null);

  const isIntraday = tab === "intraday" && hasIntraday;
  const isHourly = tab === "hourly" && hasHourly;
  const isMonthly = tab === "monthly";
  const byDays = (pts: TrendPoint[], days: number): TrendPoint[] => {
    if (days <= 0) return pts;
    const lastDate = pts[pts.length - 1]?.d?.slice(0, 10);
    if (!lastDate) return pts;
    if (days === 1) return pts.filter((p) => p.d?.slice(0, 10) === lastDate);
    const from = shiftDateKey(lastDate, -days + 1);
    return pts.filter((p) => !p.d || p.d.slice(0, 10) >= from);
  };
  // 一日分时优先用快照的 1 分钟线（更细），近5日/全部用长周期 5 分钟线。
  const snapshotIntraday: TrendPoint[] = quote.intraday.map(([d, c]) => ({
    d,
    c,
  }));
  const intradayPoints =
    intradayDays === 1 &&
    snapshotIntraday.length >= 2 &&
    snapshotIntraday[snapshotIntraday.length - 1]?.d?.slice(0, 10) ===
      intradayAll[intradayAll.length - 1]?.d?.slice(0, 10)
      ? snapshotIntraday
      : byDays(intradayAll, intradayDays);
  const hourlyPoints = byDays(hourlyAll, hourlyDays);
  const dailyPoints = byDays(dailyAll, dailyDays);
  const monthlyPoints =
    monthlyMonths > 0 ? monthlyAll.slice(-monthlyMonths) : monthlyAll;
  const points = isIntraday
    ? intradayPoints
    : isHourly
      ? hourlyPoints
      : isMonthly
        ? monthlyPoints
        : dailyPoints;
  const labelMode: LabelMode = isMonthly
    ? "month"
    : isIntraday || isHourly
      ? "time"
      : "day";

  // 切换页签/区间或长周期数据到达时，窗口与读数回到全图。
  const seriesKey = `${quote.key}|${tab}|${dailyDays}|${hourlyDays}|${intradayDays}|${monthlyMonths}|${points.length}|${points[0]?.d ?? ""}|${points[points.length - 1]?.d ?? ""}`;
  useEffect(() => {
    setWin(null);
    setScrub(null);
  }, [seriesKey]);

  const visible = win ? points.slice(win.start, win.end) : points;
  const pct = rangeChangePct(visible);
  const closes = visible.map((p) => p.c);
  const high = closes.length ? Math.max(...closes) : null;
  const low = closes.length ? Math.min(...closes) : null;
  const active = scrub !== null ? visible[scrub] : undefined;
  const first = visible[0];
  const lastVisible = visible[visible.length - 1];
  // 分时涨跌以昨收为基准（价格-当日涨跌额），其余以区间起点为基准。
  const prevClose =
    quote.price !== null && quote.change !== null
      ? quote.price - quote.change
      : null;
  const oneDayIntraday = isIntraday && intradayDays === 1;
  const base =
    oneDayIntraday && prevClose !== null && prevClose > 0
      ? prevClose
      : (first?.c ?? null);
  const baseLabel = oneDayIntraday && base === prevClose ? "较昨收" : "较区间起点";
  const missing = [
    !hasIntraday ? "分时线" : null,
    !hasHourly ? "小时线" : null,
  ].filter(Boolean);
  const curveSource = isIntraday
    ? intradayPoints === snapshotIntraday
      ? quote.intradaySource
      : long && long.minute.length >= 2
        ? long.minuteSource
        : quote.intradaySource
    : isHourly
      ? long && long.hourly.length >= 2
        ? long.hourlySource
        : quote.hourlySource
      : isMonthly
        ? (long?.monthlySource ?? null)
        : (long?.dailySource ?? quote.historySource);
  const longLoading = longQuery.isPending;
  // 预测用尽量长的日线：子模型需要长周期动量/均线，回测需要历史样本。
  const forecastPoints = dailyAll.length >= 25 ? dailyAll.slice(-1250) : all;

  const pickTab = (next: DetailTab) => {
    setTabTouched(true);
    setTab(next);
  };
  const tabButton = (value: DetailTab, label: string, aria: string) => (
    <button
      key={value}
      type="button"
      aria-label={aria}
      aria-pressed={tab === value}
      onClick={() => pickTab(value)}
      className={`rounded-full px-3 py-1.5 text-sm font-medium sm:px-3.5 ${
        tab === value
          ? "bg-[var(--accent)] text-[var(--on-accent)]"
          : "text-[var(--dim)]"
      }`}
    >
      {label}
    </button>
  );

  return (
    <DetailSheet title={quote.name} onClose={onClose}>
      <div className="mt-1 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <p className="tnum text-3xl font-semibold leading-tight">
          {quote.price != null ? formatPrice(quote.price) : "—"}
          {quote.unit && (
            <span className="ml-1 text-sm font-normal text-[var(--dim)]">{quote.unit}</span>
          )}
        </p>
        {quote.changePct !== null && (
          <p className={`tnum text-base font-semibold ${pctClass(quote.changePct)}`}>
            {quote.change !== null &&
              `${quote.change > 0 ? "+" : ""}${formatPrice(quote.change)} `}
            {formatPct(quote.changePct)}
            <span className="ml-1 text-xs font-normal text-[var(--dim)]">当日</span>
          </p>
        )}
      </div>
      <p className="mt-1 text-xs text-[var(--dim)]">
        {[
          quote.extra,
          quote.asOf ? `数据 ${formatAsOf(quote.asOf)}` : null,
        ]
          .filter(Boolean)
          .join(" · ")}
      </p>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <div className="flex w-fit max-w-full flex-wrap rounded-full bg-[var(--bg)] p-1" role="group" aria-label="走势周期">
          {hasIntraday && tabButton("intraday", "分时", "查看分时走势")}
          {hasHourly && tabButton("hourly", "小时", "查看小时走势")}
          {tabButton("daily", "日线·全部", "查看日线走势，开盘以来全部")}
          {tabButton("monthly", "月线·全部", "查看月线走势，开盘以来全部")}
        </div>
        {tab === "daily" && (
          <div className="flex w-fit flex-wrap rounded-full bg-[var(--bg)] p-1" role="group" aria-label="日线区间">
            {DAILY_RANGES.map((r) => (
              <button
                key={r.label}
                type="button"
                aria-label={`日线${r.label}`}
                aria-pressed={dailyDays === r.days}
                onClick={() => setDailyDays(r.days)}
                className={`rounded-full px-2.5 py-1 text-[13px] font-medium ${
                  dailyDays === r.days
                    ? "bg-[var(--accent)] text-[var(--on-accent)]"
                    : "text-[var(--dim)]"
                }`}
              >
                {r.label}
              </button>
            ))}
          </div>
        )}
        {isIntraday && intradayAll.length >= 2 && (
          <div className="flex w-fit flex-wrap rounded-full bg-[var(--bg)] p-1" role="group" aria-label="分时区间">
            {INTRADAY_RANGES.map((r) => (
              <button
                key={r.label}
                type="button"
                aria-label={`分时${r.label}`}
                aria-pressed={intradayDays === r.days}
                onClick={() => setIntradayDays(r.days)}
                className={`rounded-full px-2.5 py-1 text-[13px] font-medium ${
                  intradayDays === r.days
                    ? "bg-[var(--accent)] text-[var(--on-accent)]"
                    : "text-[var(--dim)]"
                }`}
              >
                {r.label}
              </button>
            ))}
          </div>
        )}
        {isHourly && hourlyAll.length >= 2 && (
          <div className="flex w-fit flex-wrap rounded-full bg-[var(--bg)] p-1" role="group" aria-label="小时区间">
            {HOURLY_RANGES.map((r) => (
              <button
                key={r.label}
                type="button"
                aria-label={`小时${r.label}`}
                aria-pressed={hourlyDays === r.days}
                onClick={() => setHourlyDays(r.days)}
                className={`rounded-full px-2.5 py-1 text-[13px] font-medium ${
                  hourlyDays === r.days
                    ? "bg-[var(--accent)] text-[var(--on-accent)]"
                    : "text-[var(--dim)]"
                }`}
              >
                {r.label}
              </button>
            ))}
          </div>
        )}
        {isMonthly && monthlyAll.length >= 2 && (
          <div className="flex w-fit flex-wrap rounded-full bg-[var(--bg)] p-1" role="group" aria-label="月线区间">
            {MONTHLY_RANGES.map((r) => (
              <button
                key={r.label}
                type="button"
                aria-label={`月线${r.label}`}
                aria-pressed={monthlyMonths === r.months}
                onClick={() => setMonthlyMonths(r.months)}
                className={`rounded-full px-2.5 py-1 text-[13px] font-medium ${
                  monthlyMonths === r.months
                    ? "bg-[var(--accent)] text-[var(--on-accent)]"
                    : "text-[var(--dim)]"
                }`}
              >
                {r.label}
              </button>
            ))}
          </div>
        )}
      </div>
      {missing.length > 0 && !longLoading && (
        <p className="mt-2 text-xs text-[var(--dim)]" aria-live="polite">
          {refreshing
            ? `正在补齐${missing.join("与")}，稍等片刻会自动显示…`
            : `该指标暂无可靠${missing.join("与")}，其余走势照常显示。`}
        </p>
      )}
      {longLoading && (
        <p className="mt-2 text-xs text-[var(--dim)]" aria-live="polite">
          正在加载开盘以来日线/月线与可得最长的分时/小时线…
        </p>
      )}
      {!longLoading && long?.note && (isMonthly || tab === "daily") && (
        <p className="mt-2 text-xs text-[var(--dim)]">{long.note}</p>
      )}

      {points.length >= 2 ? (
        <>
          <div className="mt-3 flex h-5 items-baseline justify-between gap-3">
            <p className="tnum truncate text-sm" aria-live="polite">
              {active ? (
                <>
                  <span className="text-[var(--dim)]">
                    {active.d
                      ? formatDetailLabel(active.d, labelMode)
                      : `第 ${(scrub ?? 0) + 1} 个交易日`}
                  </span>{" "}
                  <span className="font-semibold">{formatPrice(active.c)}</span>
                  {base !== null && (
                    <span className={`ml-2 ${pctClass(((active.c - base) / base) * 100)}`}>
                      {baseLabel === "较区间起点" ? "较起点" : baseLabel}{" "}
                      {formatPct(((active.c - base) / base) * 100)}
                    </span>
                  )}
                </>
              ) : (
                <span className="text-[var(--dim)]">
                  悬停或拖动曲线，查看
                  {isIntraday
                    ? "每个时点"
                    : isHourly
                      ? "每个小时"
                      : isMonthly
                        ? "每个月"
                        : "每一天"}
                  的价格
                </span>
              )}
            </p>
            <p className={`tnum shrink-0 text-sm font-semibold ${pctClass(pct)}`}>
              区间 {formatPct(pct)}
            </p>
          </div>

          <TrendChart
            points={points}
            win={win}
            onWinChange={setWin}
            scrub={scrub}
            onScrub={setScrub}
            base={base}
            baseLabel={baseLabel}
            labelMode={labelMode}
          />

          <dl className="mt-4 grid grid-cols-4 gap-2 max-[480px]:grid-cols-2">
            <Stat label="区间涨跌" value={formatPct(pct)} pct={pct} />
            <Stat label="区间最高" value={high !== null ? formatPrice(high) : "—"} />
            <Stat label="区间最低" value={low !== null ? formatPrice(low) : "—"} />
            <Stat
              label={
                lastVisible && lastVisible === points[points.length - 1]
                  ? isMonthly
                    ? "最新月收盘"
                    : "最新收盘"
                  : "窗口末点"
              }
              value={lastVisible ? formatPrice(lastVisible.c) : "—"}
            />
          </dl>
          <p className="mt-3 text-xs leading-relaxed text-[var(--dim)]">
            {isIntraday
              ? "分时走势"
              : isHourly
                ? "小时收盘走势"
                : isMonthly
                  ? "月收盘走势"
                  : "日收盘走势"}
            {first?.d && lastVisible?.d
              ? `，当前显示 ${formatDetailLabel(first.d, labelMode)} 至 ${formatDetailLabel(lastVisible.d, labelMode)}`
              : ""}
            {isIntraday && intradayAll[0]?.d
              ? `；分时数据共 ${intradayAll.length} 个时点（${formatDetailLabel(intradayAll[0].d, "time")} 至 ${formatDetailLabel(intradayAll[intradayAll.length - 1]?.d ?? "", "time")}，为数据源可得最长）`
              : ""}
            {isHourly && hourlyAll[0]?.d
              ? `；小时数据共 ${hourlyAll.length} 根（${formatDetailLabel(hourlyAll[0].d, "time")} 至 ${formatDetailLabel(hourlyAll[hourlyAll.length - 1]?.d ?? "", "time")}，为数据源可得最长）`
              : ""}
            {tab === "daily" && dailyAll[0]?.d && dailyAll[dailyAll.length - 1]?.d
              ? `；日线数据共 ${dailyAll.length} 个交易日（${formatDetailLabel(dailyAll[0].d, "day")} 至 ${formatDetailLabel(dailyAll[dailyAll.length - 1]?.d ?? "", "day")}）`
              : ""}
            {isMonthly && monthlyAll[0]?.d
              ? `；月线自 ${formatDetailLabel(monthlyAll[0].d, "month")} 起共 ${monthlyAll.length} 个月`
              : ""}
            {quote.source ? ` · 行情来源：${quote.source}` : ""}
            {curveSource ? ` · 曲线来源：${curveSource}` : ""}
            。绿涨红跌。
          </p>
          <ForecastBlock points={forecastPoints} />
        </>
      ) : (
        <p className="mt-4 rounded-[var(--radius)] bg-[var(--bg)] p-4 text-sm leading-relaxed text-[var(--dim)]">
          {longLoading
            ? "正在加载开盘以来日线/月线与可得最长的分时/小时线，稍等片刻…"
            : isMonthly
              ? (long?.note ??
                "该指标暂未取到月线数据，可切换到日线查看开盘以来走势。")
              : refreshing
                ? "正在补齐分时线与小时线，稍等片刻会自动显示…"
                : "该指标暂未取到可靠的分时线、小时线与历史日K曲线，本期只展示当前数值；下一个整点更新时会自动重试抓取。"}
        </p>
      )}
    </DetailSheet>
  );
}

function shiftDateKey(dateKey: string, days: number): string {
  const [y = 1970, m = 1, d = 1] = dateKey.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

function Stat({
  label,
  value,
  pct,
}: {
  label: string;
  value: string;
  pct?: number;
}) {
  return (
    <div className="rounded-[var(--radius)] bg-[var(--bg)] p-3">
      <dt className="text-xs text-[var(--dim)]">{label}</dt>
      <dd
        className={`tnum mt-0.5 text-base font-semibold ${pct !== undefined ? pctClass(pct) : ""}`}
      >
        {value}
      </dd>
    </div>
  );
}

/**
 * 可拉扯的走势图：拖动平移时间窗口，滚轮/双指捏合缩放，拉扯底部时间轴
 * 拉伸/压缩，悬停（或拖动）显示每个点的数值。窗口状态由父级持有，
 * 切换周期/区间时复位。
 */
function TrendChart({
  points,
  win,
  onWinChange,
  scrub,
  onScrub,
  base,
  baseLabel,
  labelMode,
}: {
  points: TrendPoint[];
  win: ViewWin | null;
  onWinChange: (win: ViewWin | null) => void;
  scrub: number | null;
  onScrub: (i: number | null) => void;
  /** tooltip 涨跌幅基准（分时为昨收，其余为区间起点）。 */
  base: number | null;
  baseLabel: string;
  labelMode: LabelMode;
}) {
  const w = 640;
  const h = 280;
  const padL = 6;
  const padR = 58;
  const padT = 14;
  const padB = 26;
  const total = points.length;
  const winStart = win?.start ?? 0;
  const visible = win ? points.slice(win.start, win.end) : points;
  const count = visible.length;
  const minCount = Math.min(total, labelMode === "month" ? 6 : 12);
  const closes = visible.map((p) => p.c);
  const min = Math.min(...closes);
  const max = Math.max(...closes);
  const span = max - min || Math.abs(max) * 0.01 || 1;
  const lo = min - span * 0.12;
  const hi = max + span * 0.12;
  const xFor = (i: number) =>
    padL + (i / Math.max(count - 1, 1)) * (w - padL - padR);
  const yFor = (v: number) =>
    padT + (1 - (v - lo) / (hi - lo)) * (h - padT - padB);
  const up = rangeChangePct(visible) >= 0;
  const color = up ? "var(--up)" : "var(--down)";
  const line = visible
    .map((p, i) => `${xFor(i).toFixed(1)},${yFor(p.c).toFixed(1)}`)
    .join(" ");
  const area = `${padL},${h - padB} ${line} ${xFor(count - 1).toFixed(1)},${h - padB}`;
  const gridVals = [0, 1, 2, 3].map((i) => lo + ((hi - lo) * i) / 3);
  const active = scrub !== null ? visible[scrub] : undefined;
  const mid = visible[Math.floor((count - 1) / 2)];

  const clampWin = (start: number, nextCount: number): ViewWin | null => {
    const c = Math.min(Math.max(Math.round(nextCount), minCount), total);
    if (c >= total) return null;
    const s = Math.min(Math.max(Math.round(start), 0), total - c);
    return { start: s, end: s + c };
  };
  const zoomAt = (anchorAbs: number, factor: number) => {
    const nextCount = count * factor;
    const frac = count > 0 ? (anchorAbs - winStart) / count : 0.5;
    onWinChange(clampWin(anchorAbs - frac * nextCount, nextCount));
  };

  const svgRef = useRef<SVGSVGElement | null>(null);
  const pointersRef = useRef(new Map<number, { x: number; y: number }>());
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startStart: number;
    startCount: number;
    mode: "pan" | "axis";
    anchorAbs: number;
    frac: number;
  } | null>(null);
  const pinchRef = useRef<{
    dist: number;
    startCount: number;
    anchorAbs: number;
    frac: number;
  } | null>(null);

  const indexAt = (clientX: number): number => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect) return 0;
    const ratio = (clientX - rect.left) / rect.width;
    const plotRatio = (ratio * w - padL) / (w - padL - padR);
    const idx = Math.round(plotRatio * (count - 1));
    return Math.min(Math.max(idx, 0), count - 1);
  };

  // 滚轮缩放（需非 passive 监听才能阻止页面滚动）。
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = svg.getBoundingClientRect();
      const ratio = (e.clientX - rect.left) / rect.width;
      const plotRatio = Math.min(
        Math.max((ratio * w - padL) / (w - padL - padR), 0),
        1,
      );
      const anchorAbs = winStart + plotRatio * count;
      const nextCount = count * Math.exp(e.deltaY * 0.0016);
      const c = Math.min(Math.max(Math.round(nextCount), minCount), total);
      if (c >= total) {
        onWinChange(null);
        return;
      }
      const s = Math.min(
        Math.max(Math.round(anchorAbs - plotRatio * c), 0),
        total - c,
      );
      onWinChange({ start: s, end: s + c });
    };
    svg.addEventListener("wheel", onWheel, { passive: false });
    return () => svg.removeEventListener("wheel", onWheel);
  }, [winStart, count, total, minCount, onWinChange]);

  const handlePointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    const svg = svgRef.current;
    if (!svg) return;
    try {
      svg.setPointerCapture(e.pointerId);
    } catch {
      // 个别浏览器不支持时忽略，仍可悬停读数
    }
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    onScrub(indexAt(e.clientX));
    if (pointersRef.current.size === 2) {
      const [a, b] = [...pointersRef.current.values()];
      if (a && b) {
        const midX = (a.x + b.x) / 2;
        const idx = indexAt(midX);
        pinchRef.current = {
          dist: Math.hypot(a.x - b.x, a.y - b.y) || 1,
          startCount: count,
          anchorAbs: winStart + idx,
          frac: count > 0 ? idx / count : 0.5,
        };
      }
      dragRef.current = null;
      return;
    }
    const rect = svg.getBoundingClientRect();
    const yInSvg = ((e.clientY - rect.top) / rect.height) * h;
    const idx = indexAt(e.clientX);
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startStart: winStart,
      startCount: count,
      // 底部时间轴区域拖动 = 拉伸/压缩时间轴；绘图区拖动 = 平移。
      mode: yInSvg > h - padB ? "axis" : "pan",
      anchorAbs: winStart + idx,
      frac: count > 0 ? idx / count : 0.5,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const svg = svgRef.current;
    if (!svg) return;
    if (pointersRef.current.has(e.pointerId)) {
      pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    }
    if (pinchRef.current && pointersRef.current.size >= 2) {
      const [a, b] = [...pointersRef.current.values()];
      if (a && b) {
        const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
        const nextCount = pinchRef.current.startCount * (pinchRef.current.dist / dist);
        onWinChange(
          clampWin(
            pinchRef.current.anchorAbs - pinchRef.current.frac * nextCount,
            nextCount,
          ),
        );
        onScrub(indexAt((a.x + b.x) / 2));
      }
      return;
    }
    const drag = dragRef.current;
    if (drag && e.buttons > 0) {
      const dx = e.clientX - drag.startX;
      const rect = svg.getBoundingClientRect();
      const plotPx = (rect.width * (w - padL - padR)) / w;
      if (drag.mode === "axis") {
        // 向右拉 = 拉伸放大，向左推 = 压缩缩小
        const nextCount = drag.startCount * Math.exp(-dx / 160);
        onWinChange(clampWin(drag.anchorAbs - drag.frac * nextCount, nextCount));
      } else if (drag.startCount < total) {
        const shift = -Math.round((dx / Math.max(plotPx, 1)) * drag.startCount);
        onWinChange(clampWin(drag.startStart + shift, drag.startCount));
      }
      onScrub(indexAt(e.clientX));
      return;
    }
    if (e.pointerType === "mouse") onScrub(indexAt(e.clientX));
  };

  const endPointer = (e: React.PointerEvent<SVGSVGElement>) => {
    pointersRef.current.delete(e.pointerId);
    if (pointersRef.current.size < 2) pinchRef.current = null;
    if (pointersRef.current.size === 1) {
      // 双指变单指：以当前窗口重新起拖，避免跳动
      const [remaining] = [...pointersRef.current.entries()];
      if (remaining) {
        const [pointerId, pos] = remaining;
        const idx = indexAt(pos.x);
        dragRef.current = {
          pointerId,
          startX: pos.x,
          startStart: winStart,
          startCount: count,
          mode: "pan",
          anchorAbs: winStart + idx,
          frac: count > 0 ? idx / count : 0.5,
        };
      }
    } else if (pointersRef.current.size === 0) {
      dragRef.current = null;
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const center = winStart + count / 2;
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      const shift = Math.round(count * 0.1) * (e.key === "ArrowLeft" ? -1 : 1);
      onWinChange(clampWin(winStart + shift, count));
    } else if (e.key === "+" || e.key === "=") {
      e.preventDefault();
      zoomAt(center, 0.6);
    } else if (e.key === "-" || e.key === "_") {
      e.preventDefault();
      zoomAt(center, 1.7);
    } else if (e.key === "0") {
      e.preventDefault();
      onWinChange(null);
    }
  };

  const axisLabel = (d: string): string => {
    if (labelMode === "time") {
      // 跨年长区间（小时全部/分时全部）轴标签带年份，避免混淆。
      const firstYear = visible[0]?.d?.slice(0, 4);
      const lastYear = visible[count - 1]?.d?.slice(0, 4);
      if (firstYear && lastYear && firstYear !== lastYear) {
        const [date = "", time] = d.split(" ");
        const [y = "", m = "1", day = "1"] = date.split("-");
        return count > 1500
          ? `${y}年${Number(m)}月`
          : `${y}年${Number(m)}月${Number(day)}日${time ? ` ${time}` : ""}`;
      }
      return formatPointLabel(d);
    }
    const [y = "", m = "1", day = "1"] = d.split("-");
    if (labelMode === "month") return `${y}年${Number(m)}月`;
    const firstYear = visible[0]?.d?.slice(0, 4);
    const lastYear = visible[count - 1]?.d?.slice(0, 4);
    return firstYear !== lastYear || count > 260
      ? `${y}年${Number(m)}月`
      : `${Number(m)}月${Number(day)}日`;
  };

  const tipPct =
    active && base !== null ? ((active.c - base) / base) * 100 : null;
  const tipLeft =
    scrub !== null
      ? Math.min(Math.max((xFor(scrub) / w) * 100, 16), 84)
      : 0;
  const tipTop = active ? (yFor(active.c) / h) * 100 : 0;
  const zoomed = win !== null;

  return (
    <div className="mt-1">
      <div
        className="relative rounded-[var(--radius)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
        tabIndex={0}
        role="application"
        aria-label="走势曲线，可拖动平移，滚轮或双指缩放，拉扯底部时间轴拉伸，悬停查看数值"
        onKeyDown={handleKeyDown}
      >
        <svg
          ref={svgRef}
          viewBox={`0 0 ${w} ${h}`}
          role="img"
          aria-label="走势曲线，拖动平移，滚轮或双指缩放，悬停查看每个点的价格"
          className="w-full cursor-grab touch-none select-none active:cursor-grabbing"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={endPointer}
          onPointerCancel={endPointer}
          onPointerLeave={(e) => {
            if (e.pointerType === "mouse" && !dragRef.current) onScrub(null);
          }}
        >
          {gridVals.map((v) => (
            <g key={v}>
              <line
                x1={padL}
                x2={w - padR}
                y1={yFor(v)}
                y2={yFor(v)}
                stroke="var(--border)"
                strokeWidth="1"
              />
              <text x={w - padR + 6} y={yFor(v) + 4} fontSize="12" fill="var(--dim)">
                {formatPrice(v)}
              </text>
            </g>
          ))}
          <polygon points={area} fill={color} opacity="0.12" />
          <polyline
            points={line}
            fill="none"
            stroke={color}
            strokeWidth="2.4"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
          {active && scrub !== null ? (
            <g>
              <line
                x1={xFor(scrub)}
                x2={xFor(scrub)}
                y1={padT}
                y2={h - padB}
                stroke="var(--dim)"
                strokeWidth="1"
                strokeDasharray="3 3"
              />
              <circle cx={xFor(scrub)} cy={yFor(active.c)} r="5" fill={color} stroke="var(--surface)" strokeWidth="2" />
            </g>
          ) : (
            <circle
              cx={xFor(count - 1)}
              cy={yFor(visible[count - 1]?.c ?? 0)}
              r="4"
              fill={color}
              stroke="var(--surface)"
              strokeWidth="2"
            />
          )}
          {visible[0]?.d && (
            <text x={padL} y={h - 6} fontSize="12" fill="var(--dim)">
              {axisLabel(visible[0].d)}
            </text>
          )}
          {mid?.d && (
            <text x={w / 2} y={h - 6} textAnchor="middle" fontSize="12" fill="var(--dim)">
              {axisLabel(mid.d)}
            </text>
          )}
          {visible[count - 1]?.d && (
            <text x={w - padR} y={h - 6} textAnchor="end" fontSize="12" fill="var(--dim)">
              {axisLabel(visible[count - 1]?.d ?? "")}
            </text>
          )}
        </svg>
        {active && scrub !== null && (
          <div
            className="tnum pointer-events-none absolute z-10 whitespace-nowrap rounded-lg bg-[var(--text)] px-2.5 py-1.5 text-xs leading-relaxed text-[var(--bg)] shadow-lg"
            style={{
              left: `${tipLeft}%`,
              top: `${tipTop}%`,
              transform:
                tipTop > 34
                  ? "translate(-50%, calc(-100% - 12px))"
                  : "translate(-50%, 14px)",
            }}
          >
            <div className="opacity-70">
              {active.d
                ? formatDetailLabel(active.d, labelMode)
                : `第 ${scrub + 1} 个交易日`}
            </div>
            <div className="text-sm font-semibold">{formatPrice(active.c)}</div>
            {tipPct !== null && (
              <div
                style={{
                  color: tipPct >= 0 ? "var(--up-chip)" : "var(--down-chip)",
                }}
              >
                {baseLabel} {formatPct(tipPct)}
              </div>
            )}
          </div>
        )}
      </div>
      <div className="mt-1 flex items-center justify-between gap-3">
        <p className="text-xs text-[var(--dim)]">
          拖动平移 · 滚轮/双指缩放 · 拉扯底部时间轴拉伸
          {zoomed ? ` · 显示 ${count}/${total} 个点` : ""}
        </p>
        <div className="flex shrink-0 gap-1" role="group" aria-label="曲线缩放">
          <button
            type="button"
            aria-label="放大曲线"
            disabled={count <= minCount}
            onClick={() => zoomAt(winStart + count / 2, 0.55)}
            className="rounded-full bg-[var(--bg)] px-3 py-1 text-xs font-medium text-[var(--dim)] disabled:opacity-40"
          >
            放大
          </button>
          <button
            type="button"
            aria-label="缩小曲线"
            disabled={!zoomed}
            onClick={() => zoomAt(winStart + count / 2, 1.8)}
            className="rounded-full bg-[var(--bg)] px-3 py-1 text-xs font-medium text-[var(--dim)] disabled:opacity-40"
          >
            缩小
          </button>
          <button
            type="button"
            aria-label="复位曲线窗口"
            disabled={!zoomed}
            onClick={() => onWinChange(null)}
            className="rounded-full bg-[var(--bg)] px-3 py-1 text-xs font-medium text-[var(--dim)] disabled:opacity-40"
          >
            复位
          </button>
        </div>
      </div>
    </div>
  );
}

function BondsDetail({
  payload,
  onClose,
}: {
  payload: Payload;
  onClose: () => void;
}) {
  const { us, cn10y } = payload.bonds;
  const us10y = us.find((b) => b.tenor === "10年期");
  const us2y = us.find((b) => b.tenor === "2年期");
  const spread2s10s =
    us10y?.yieldPct != null && us2y?.yieldPct != null
      ? Math.round((us10y.yieldPct - us2y.yieldPct) * 100)
      : null;
  return (
    <DetailSheet title="美国国债收益率曲线" onClose={onClose}>
      <p className="mt-1 text-sm text-[var(--dim)]">
        各期限收益率连成的曲线：短端反映政策利率预期，长端反映增长与通胀预期。
        {spread2s10s !== null &&
          `当前 2年–10年利差 ${spread2s10s > 0 ? "+" : ""}${spread2s10s}bp${spread2s10s < 0 ? "（倒挂）" : ""}。`}
      </p>
      <div className="mt-3">
        <YieldCurve points={us} />
      </div>
      <div className="mt-3 divide-y divide-[var(--border)]">
        {us.map((b) => (
          <div key={b.tenor} className="flex items-baseline justify-between gap-3 py-2.5">
            <span className="text-sm font-medium">{b.tenor}</span>
            <span className="tnum text-base font-semibold">
              {b.yieldPct != null ? `${b.yieldPct.toFixed(2)}%` : "—"}
            </span>
            <span
              className={`tnum w-16 text-right text-sm ${
                b.bpChange === null || b.bpChange === 0
                  ? "text-[var(--dim)]"
                  : b.bpChange > 0
                    ? "text-[var(--up)]"
                    : "text-[var(--down)]"
              }`}
            >
              {b.bpChange !== null ? `${b.bpChange > 0 ? "+" : ""}${b.bpChange}bp` : "—"}
            </span>
            <span className="tnum w-24 text-right text-xs text-[var(--dim)]">
              {b.asOf ?? ""}
            </span>
          </div>
        ))}
        {cn10y && (
          <div className="flex items-baseline justify-between gap-3 py-2.5">
            <span className="text-sm font-medium">中国10年期</span>
            <span className="tnum text-base font-semibold">{cn10y.yieldPct.toFixed(2)}%</span>
            <span className="w-16" />
            <span className="tnum w-24 text-right text-xs text-[var(--dim)]">
              {cn10y.asOf ?? "新闻检索"}
            </span>
          </div>
        )}
      </div>
      <p className="mt-3 text-xs leading-relaxed text-[var(--dim)]">
        美债收益率来源：美联储 FRED（DGS3MO/DGS2/DGS5/DGS10/DGS30），发布有数日滞后，日期见每行标注；bp
        为与上一观测日的变化。
      </p>
    </DetailSheet>
  );
}

function formatDateShort(dateKey: string): string {
  const [, m = "1", d = "1"] = dateKey.split("-");
  return `${Number(m)}月${Number(d)}日`;
}


// ---------- 下一步预测（多模型集成 + 回测校准） ----------

/**
 * 未来10个交易日方向概率：多个公开方法的子模型各自打分（-1 偏空 ~ +1 偏多），
 * 按固定权重做简单平均集成（预测组合文献表明简单平均往往比估计最优权重更稳健），
 * 再把集成分数换算成收益分布的漂移，用 EWMA/GARCH 式波动率定震荡区间，
 * 最后用该标的自身历史的走步回测（每10日一个不重叠样本）选概率收缩系数校准，
 * 并展示回测命中率与 Brier 分数，让概率可检验而不是拍脑袋。
 *
 * 子模型（均为公开方法，只借思路、自行实现）：
 * - 时间序列动量 TSMOM（Moskowitz、Ooi、Pedersen 2012）：多周期收益按波动率标准化
 * - 均线交叉 EMA20/50、SMA50/200（TradingView 公开指标常用设置）
 * - MACD(12,26,9)、RSI(14, Wilder 平滑)、布林带 %B(20,2)（TradingView 公开指标）
 * - Supertrend(ATR10×3)（TradingView 社区公开方法；本页只有收盘价，
 *   ATR 用收盘价变动近似并在页面注明，不冒充真实最高/最低价 ATR）
 * - 斐波那契回撤 0.382/0.5/0.618 区间（TradingView 公开画线工具思路；证据较弱，权重最低）
 * - 短期反转（Jegadeesh 1990 / Lehmann 1990 的一周反转）
 * - Holt 阻尼趋势指数平滑 ETS（Hyndman 等的 ETS 框架，参数按一步预测误差网格选取）
 * 波动率：RiskMetrics EWMA（λ=0.94）+ 向长期方差均值回复（GARCH 式）。
 * VWAP 需要成交量，本页数据源只有收盘价，未纳入，也不用均价冒充。
 */

type SubModel = {
  label: string;
  value: string;
  /** -1 偏空 ~ +1 偏多 */
  score: number;
  weight: number;
};

type Forecast = {
  up: number;
  flat: number;
  down: number;
  subs: SubModel[];
  /** 子模型加权一致性 0-100% */
  agreement: number;
  volDailyPct: number;
  sigmaHorizonPct: number;
  backtest: {
    n: number;
    hitRate: number | null;
    brier: number;
    baseBrier: number;
    shrink: number;
  } | null;
};

const FORECAST_HORIZON = 10; // 交易日

function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

/** 标准正态 CDF（erf 近似）。 */
function normCdf(x: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const poly =
    t *
    (0.31938153 +
      t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  const upper = 1 - Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI) * poly;
  return x >= 0 ? upper : 1 - upper;
}

function emaSeries(values: number[], period: number): number[] {
  const k = 2 / (period + 1);
  const out: number[] = [];
  let prev = values[0] ?? 0;
  values.forEach((v, i) => {
    prev = i === 0 ? v : v * k + prev * (1 - k);
    out.push(prev);
  });
  return out;
}

function smaLast(values: number[], period: number): number | null {
  if (values.length < period) return null;
  const tail = values.slice(-period);
  return tail.reduce((a, b) => a + b, 0) / period;
}

type ScoreResult = {
  score: number;
  subs: SubModel[];
  agreement: number;
  volDaily: number;
  sigmaHorizon: number;
  flatThreshold: number;
  /** 历史平均漂移先验（已收缩），与子模型分数共同决定分布均值 */
  driftHorizon: number;
};

/** 用截至当日的收盘价序列算集成分数与波动率（回测时对历史时点重复调用）。 */
function ensembleScore(allCloses: number[]): ScoreResult | null {
  const closes = allCloses.slice(-420);
  const n = closes.length;
  if (n < 25) return null;
  const last = closes[n - 1] ?? 0;
  if (!(last > 0)) return null;
  const logRet: number[] = [];
  for (let i = 1; i < n; i++) {
    const prev = closes[i - 1] ?? 0;
    const cur = closes[i] ?? 0;
    if (prev > 0 && cur > 0) logRet.push(Math.log(cur / prev));
  }
  if (logRet.length < 20) return null;

  // RiskMetrics EWMA 波动率（λ=0.94）+ 长期方差
  let ewmaVar = logRet.slice(0, 20).reduce((a, r) => a + r * r, 0) / 20;
  for (const r of logRet) ewmaVar = 0.94 * ewmaVar + 0.06 * r * r;
  const longTail = logRet.slice(-250);
  const longVar = longTail.reduce((a, r) => a + r * r, 0) / Math.max(longTail.length, 1);
  const volDaily = clamp(Math.sqrt(ewmaVar), 0.0005, 0.15);
  // GARCH 式均值回复：未来 h 日平均方差向长期方差靠拢（持续性 0.98/日）
  let varSum = 0;
  for (let h = 1; h <= FORECAST_HORIZON; h++) {
    varSum += longVar + Math.pow(0.98, h - 1) * (ewmaVar - longVar);
  }
  const sigmaHorizon = Math.sqrt(Math.max(varSum, 1e-8));

  const subs: SubModel[] = [];
  const tanh = Math.tanh;

  // 1) 时间序列动量：多周期收益 / (波动率×√周期) 标准化后平均
  {
    const horizons: Array<[number, number]> = [
      [20, 0.35],
      [60, 0.3],
      [120, 0.2],
      [250, 0.15],
    ];
    let sum = 0;
    let wsum = 0;
    let mom60: number | null = null;
    for (const [h, w] of horizons) {
      const base = closes[n - 1 - h];
      if (base === undefined || base <= 0) continue;
      const z = Math.log(last / base) / (volDaily * Math.sqrt(h));
      sum += w * tanh(z / 1.4);
      wsum += w;
      if (h === 60) mom60 = (last / base - 1) * 100;
      if (h === 20 && mom60 === null) mom60 = (last / base - 1) * 100;
    }
    if (wsum > 0) {
      subs.push({
        label: "时间序列动量",
        value: mom60 !== null ? `60日 ${formatPct(mom60)}` : "—",
        score: clamp(sum / wsum, -1, 1),
        weight: 0.2,
      });
    }
  }

  // 2) 均线交叉：EMA20/50、SMA50/200、价格相对 SMA200
  {
    const parts: number[] = [];
    let label = "";
    if (n >= 50) {
      const ema20 = emaSeries(closes, 20)[n - 1] ?? last;
      const ema50 = emaSeries(closes, 50)[n - 1] ?? last;
      parts.push(tanh(((ema20 - ema50) / last) / (volDaily * Math.sqrt(20)) / 1.2));
      label = ema20 >= ema50 ? "EMA20>50" : "EMA20<50";
    }
    const sma50 = smaLast(closes, 50);
    const sma200 = smaLast(closes, 200);
    if (sma50 !== null && sma200 !== null) {
      parts.push(tanh(((sma50 - sma200) / last) / (volDaily * Math.sqrt(60)) / 1.2));
      label += label ? " · " : "";
      label += sma50 >= sma200 ? "SMA50>200" : "SMA50<200";
    } else if (sma50 !== null) {
      parts.push(tanh(((last - sma50) / last) / (volDaily * Math.sqrt(20)) / 1.2));
      label = last >= sma50 ? "价>SMA50" : "价<SMA50";
    }
    if (parts.length > 0) {
      subs.push({
        label: "均线交叉",
        value: label,
        score: clamp(parts.reduce((a, b) => a + b, 0) / parts.length, -1, 1),
        weight: 0.16,
      });
    }
  }

  // 3) MACD(12,26,9)：柱状图与 MACD 线按价格×波动率标准化
  if (n >= 40) {
    const ema12 = emaSeries(closes, 12);
    const ema26 = emaSeries(closes, 26);
    const macdLine = closes.map((_, i) => (ema12[i] ?? 0) - (ema26[i] ?? 0));
    const signal = emaSeries(macdLine.slice(26), 9);
    const macd = macdLine[n - 1] ?? 0;
    const sig = signal[signal.length - 1] ?? 0;
    const hist = macd - sig;
    const unit = last * volDaily;
    const score = clamp(
      0.7 * tanh(hist / unit / 0.45) + 0.3 * tanh(macd / unit / 1.6),
      -1,
      1,
    );
    subs.push({
      label: "MACD(12,26,9)",
      value: hist >= 0 ? "柱为正" : "柱为负",
      score,
      weight: 0.12,
    });
  }

  // 4) RSI(14)：Wilder 平滑；中段顺势、极端区反向修正
  {
    let avgGain = 0;
    let avgLoss = 0;
    const start = Math.max(1, n - 250);
    let seeded = false;
    for (let i = start; i < n; i++) {
      const diff = (closes[i] ?? 0) - (closes[i - 1] ?? 0);
      const gain = Math.max(diff, 0);
      const loss = Math.max(-diff, 0);
      if (!seeded) {
        avgGain = gain;
        avgLoss = loss;
        seeded = true;
      } else {
        avgGain = (avgGain * 13 + gain) / 14;
        avgLoss = (avgLoss * 13 + loss) / 14;
      }
    }
    const rsi = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
    let score = 0.55 * tanh((rsi - 50) / 22);
    if (rsi > 70) score -= 0.75 * tanh((rsi - 70) / 12);
    if (rsi < 30) score += 0.75 * tanh((30 - rsi) / 12);
    subs.push({
      label: "RSI(14)",
      value: rsi.toFixed(0),
      score: clamp(score, -1, 1),
      weight: 0.1,
    });
  }

  // 5) 布林带 %B(20,2)：带内位置顺势、冲出带外反向；带宽收窄（挤压）时震荡区间收窄
  let squeeze = false;
  {
    const sma20 = smaLast(closes, 20);
    if (sma20 !== null) {
      const tail = closes.slice(-20);
      const sd = Math.sqrt(
        tail.reduce((a, c) => a + (c - sma20) ** 2, 0) / tail.length,
      );
      const upper = sma20 + 2 * sd;
      const lower = sma20 - 2 * sd;
      const pctB = upper > lower ? (last - lower) / (upper - lower) : 0.5;
      let score = 0.5 * tanh((pctB - 0.5) * 2.2);
      if (pctB > 1) score -= Math.min(0.7, (pctB - 1) * 1.4);
      if (pctB < 0) score += Math.min(0.7, -pctB * 1.4);
      subs.push({
        label: "布林带 %B",
        value: pctB.toFixed(2),
        score: clamp(score, -1, 1),
        weight: 0.08,
      });
      // 带宽在近120日的分位：低于20分位视为挤压，突破概率上升
      const widths: number[] = [];
      for (let end = Math.max(20, n - 120); end <= n; end += 2) {
        const win = closes.slice(end - 20, end);
        const mean = win.reduce((a, b) => a + b, 0) / win.length;
        const wsd = Math.sqrt(
          win.reduce((a, c) => a + (c - mean) ** 2, 0) / win.length,
        );
        if (mean > 0) widths.push((4 * wsd) / mean);
      }
      if (widths.length >= 20) {
        const cur = widths[widths.length - 1] ?? 0;
        const rank = widths.filter((w) => w <= cur).length / widths.length;
        squeeze = rank <= 0.2;
      }
    }
  }

  // 6) Supertrend(ATR10×3)：收盘价变动近似 ATR，轨道棘轮式跟随、穿越翻向
  {
    const start = Math.max(1, n - 250);
    let atr = Math.abs((closes[start] ?? 0) - (closes[start - 1] ?? 0));
    let finalUpper = Number.POSITIVE_INFINITY;
    let finalLower = Number.NEGATIVE_INFINITY;
    let trendUp = true;
    let band = last;
    for (let i = start; i < n; i++) {
      const c = closes[i] ?? 0;
      const prevC = closes[i - 1] ?? c;
      atr = (atr * 9 + Math.abs(c - prevC)) / 10;
      const basicUpper = c + 3 * atr;
      const basicLower = c - 3 * atr;
      finalUpper =
        basicUpper < finalUpper || prevC > finalUpper ? basicUpper : finalUpper;
      finalLower =
        basicLower > finalLower || prevC < finalLower ? basicLower : finalLower;
      if (c > finalUpper) trendUp = true;
      else if (c < finalLower) trendUp = false;
      band = trendUp ? finalLower : finalUpper;
    }
    const dist = atr > 0 ? Math.abs(last - band) / atr : 0;
    const score = (trendUp ? 1 : -1) * (0.35 + 0.4 * tanh(dist / 3));
    subs.push({
      label: "Supertrend",
      value: trendUp ? "轨道下方支撑" : "轨道上方压制",
      score: clamp(score, -1, 1),
      weight: 0.14,
    });
  }

  // 7) 斐波那契回撤：近180日波段，黄金区间（0.382–0.618）顺势支撑/阻力
  if (n >= 60) {
    const win = closes.slice(-180);
    let hiIdx = 0;
    let loIdx = 0;
    win.forEach((c, i) => {
      if (c > (win[hiIdx] ?? 0)) hiIdx = i;
      if (c < (win[loIdx] ?? Number.POSITIVE_INFINITY)) loIdx = i;
    });
    const hi = win[hiIdx] ?? last;
    const lo = win[loIdx] ?? last;
    if (hi > lo) {
      const upLeg = hiIdx > loIdx;
      const retr = upLeg ? (hi - last) / (hi - lo) : (last - lo) / (hi - lo);
      const curve: Array<[number, number]> = [
        [0, 0.45],
        [0.236, 0.55],
        [0.382, 0.7],
        [0.5, 0.75],
        [0.618, 0.65],
        [0.786, 0],
        [1, -0.7],
      ];
      let s = curve[curve.length - 1]?.[1] ?? 0;
      for (let i = 1; i < curve.length; i++) {
        const [x1, y1] = curve[i] ?? [1, 0];
        const [x0, y0] = curve[i - 1] ?? [0, 0];
        if (retr <= x1) {
          s = x1 > x0 ? y0 + ((y1 - y0) * (retr - x0)) / (x1 - x0) : y1;
          break;
        }
      }
      subs.push({
        label: "斐波那契回撤",
        value: `回撤 ${(clamp(retr, 0, 1) * 100).toFixed(0)}%`,
        score: clamp(upLeg ? s : -s, -1, 1),
        weight: 0.05,
      });
    }
  }

  // 8) 短期反转：近5日极端涨跌倾向部分回吐
  {
    const base = closes[n - 6];
    if (base !== undefined && base > 0) {
      const z = Math.log(last / base) / (volDaily * Math.sqrt(5));
      subs.push({
        label: "短期反转",
        value: `5日 ${formatPct((last / base - 1) * 100)}`,
        score: clamp(-0.8 * tanh(z / 1.8), -1, 1),
        weight: 0.05,
      });
    }
  }

  // 9) Holt 阻尼趋势（ETS）：对数价格，参数按一步预测误差网格选取
  {
    const y = closes.slice(-180).map((c) => Math.log(Math.max(c, 1e-9)));
    let best: { sse: number; level: number; trend: number; phi: number } | null = null;
    for (const alpha of [0.15, 0.3, 0.5]) {
      for (const beta of [0.02, 0.08, 0.2]) {
        for (const phi of [0.88, 0.96]) {
          let level = y[0] ?? 0;
          let trend = (y[Math.min(10, y.length - 1)] ?? level) - level;
          trend /= Math.min(10, Math.max(y.length - 1, 1));
          let sse = 0;
          for (let i = 1; i < y.length; i++) {
            const pred = level + phi * trend;
            const err = (y[i] ?? 0) - pred;
            sse += err * err;
            const newLevel = alpha * (y[i] ?? 0) + (1 - alpha) * pred;
            trend = beta * (newLevel - level) + (1 - beta) * phi * trend;
            level = newLevel;
          }
          if (!best || sse < best.sse) best = { sse, level, trend, phi };
        }
      }
    }
    if (best) {
      let drift = 0;
      let p = 1;
      for (let h = 0; h < FORECAST_HORIZON; h++) {
        p *= best.phi;
        drift += p * best.trend;
      }
      subs.push({
        label: "Holt阻尼趋势",
        value: `10日漂移 ${formatPct(drift * 100)}`,
        score: clamp(tanh((drift / sigmaHorizon) * 1.6), -1, 1),
        weight: 0.1,
      });
    }
  }

  if (subs.length === 0) return null;
  const wsum = subs.reduce((a, s) => a + s.weight, 0);
  const score = clamp(
    subs.reduce((a, s) => a + s.weight * s.score, 0) / wsum,
    -1,
    1,
  );
  const agreeWeight = subs
    .filter((s) => Math.sign(s.score) === Math.sign(score) && s.score !== 0)
    .reduce((a, s) => a + s.weight * Math.abs(s.score), 0);
  const totalWeight = subs.reduce((a, s) => a + s.weight * Math.abs(s.score), 0);
  const driftTail = logRet.slice(-500);
  const meanRet =
    driftTail.reduce((a, r) => a + r, 0) / Math.max(driftTail.length, 1);
  return {
    score,
    subs,
    agreement:
      totalWeight > 0 ? Math.round((agreeWeight / totalWeight) * 100) : 50,
    volDaily,
    sigmaHorizon,
    flatThreshold: 0.35 * sigmaHorizon * (squeeze ? 0.85 : 1),
    driftHorizon: clamp(
      meanRet * FORECAST_HORIZON * 0.5,
      -0.3 * sigmaHorizon,
      0.3 * sigmaHorizon,
    ),
  };
}

/** 集成分数 -> 上涨/震荡/下跌概率：收益 ~ N(漂移, σ²)，震荡为 |收益|≤阈值。 */
function probsFromScore(
  r: ScoreResult,
  shrink: number,
): { up: number; flat: number; down: number } {
  const mu = r.driftHorizon + r.score * 0.45 * r.sigmaHorizon * shrink;
  const thr = r.flatThreshold;
  const up = 1 - normCdf((thr - mu) / r.sigmaHorizon);
  const down = normCdf((-thr - mu) / r.sigmaHorizon);
  const flat = Math.max(0, 1 - up - down);
  return { up, flat, down };
}

function forecast(points: TrendPoint[]): Forecast | null {
  const closes = points.map((p) => p.c).filter((c) => c > 0);
  const current = ensembleScore(closes);
  if (!current) return null;

  // 走步回测：每10日一个不重叠样本，只用当时之前的数据打分，
  // 以 Brier 分数选概率收缩系数（0=完全不信模型，1=全信），并报告命中率。
  let backtest: Forecast["backtest"] = null;
  let shrink = 0.6;
  if (closes.length >= 340) {
    const samples: Array<{
      r: ScoreResult;
      outcome: "up" | "flat" | "down";
      ret: number;
    }> = [];
    const from = Math.max(270, closes.length - 1000);
    for (let t = from; t + FORECAST_HORIZON < closes.length; t += FORECAST_HORIZON) {
      const r = ensembleScore(closes.slice(0, t + 1));
      const p0 = closes[t] ?? 0;
      const p1 = closes[t + FORECAST_HORIZON] ?? 0;
      if (!r || p0 <= 0 || p1 <= 0) continue;
      const ret = Math.log(p1 / p0);
      const outcome = ret > r.flatThreshold ? "up" : ret < -r.flatThreshold ? "down" : "flat";
      samples.push({ r, outcome, ret });
    }
    if (samples.length >= 20) {
      const brierOf = (s: number) =>
        samples.reduce((acc, { r, outcome }) => {
          const p = probsFromScore(r, s);
          return (
            acc +
            (p.up - (outcome === "up" ? 1 : 0)) ** 2 +
            (p.flat - (outcome === "flat" ? 1 : 0)) ** 2 +
            (p.down - (outcome === "down" ? 1 : 0)) ** 2
          );
        }, 0) / samples.length;
      let bestShrink = 0.5;
      let bestBrier = Number.POSITIVE_INFINITY;
      for (const s of [0, 0.25, 0.5, 0.75, 1]) {
        const b = brierOf(s);
        if (b < bestBrier - 1e-9) {
          bestBrier = b;
          bestShrink = s;
        }
      }
      shrink = bestShrink;
      const base = {
        up: samples.filter((x) => x.outcome === "up").length / samples.length,
        flat: samples.filter((x) => x.outcome === "flat").length / samples.length,
        down: samples.filter((x) => x.outcome === "down").length / samples.length,
      };
      const baseBrier =
        samples.reduce(
          (acc, { outcome }) =>
            acc +
            (base.up - (outcome === "up" ? 1 : 0)) ** 2 +
            (base.flat - (outcome === "flat" ? 1 : 0)) ** 2 +
            (base.down - (outcome === "down" ? 1 : 0)) ** 2,
          0,
        ) / samples.length;
      const directional = samples.filter(
        (x) => Math.abs(x.r.score) > 0.15 && x.outcome !== "flat",
      );
      const hits = directional.filter(
        (x) => Math.sign(x.r.score) === Math.sign(x.ret),
      ).length;
      backtest = {
        n: samples.length,
        hitRate:
          directional.length >= 10
            ? Math.round((hits / directional.length) * 100)
            : null,
        brier: bestBrier,
        baseBrier,
        shrink: bestShrink,
      };
    }
  }

  const raw = probsFromScore(current, shrink);
  // 概率封顶 4%–78% 后归一化，避免假装确定；最大余数法凑整到 100。
  const capped = [raw.up, raw.flat, raw.down].map((p) => clamp(p, 0.04, 0.78));
  const total = capped.reduce((a, b) => a + b, 0);
  const exact = capped.map((p) => (p / total) * 100);
  const rounded = exact.map((p) => Math.floor(p));
  let remainder = 100 - rounded.reduce((a, b) => a + b, 0);
  const order = exact
    .map((p, i) => ({ frac: p - Math.floor(p), i }))
    .sort((a, b) => b.frac - a.frac);
  for (const { i } of order) {
    if (remainder <= 0) break;
    rounded[i] = (rounded[i] ?? 0) + 1;
    remainder -= 1;
  }

  return {
    up: rounded[0] ?? 0,
    flat: rounded[1] ?? 0,
    down: rounded[2] ?? 0,
    subs: current.subs,
    agreement: current.agreement,
    volDailyPct: current.volDaily * 100,
    sigmaHorizonPct: current.sigmaHorizon * 100,
    backtest,
  };
}

const FORECAST_SOURCES: Array<{ label: string; href: string }> = [
  {
    label: "时间序列动量",
    href: "https://howdofutureswork.com/articles/time-series-momentum-explained",
  },
  {
    label: "RSI/MACD/布林带定义",
    href: "https://shobfree.com/blog/how-to-use-technical-indicators-sma-ema-rsi-macd-bollinger",
  },
  {
    label: "TradingView 公开指标（Supertrend 等）",
    href: "https://www.tradingview.com/scripts/page-409/?script_type=indicators&video=yes&sort=recent",
  },
  {
    label: "斐波那契回撤（TradingView 公开脚本说明）",
    href: "https://www.tradingview.com/script/siba2zv1/",
  },
  {
    label: "EWMA 波动率（RiskMetrics）",
    href: "https://appliedquantfinance.com/lesson/vol-ewma/read",
  },
  {
    label: "预测组合（简单平均）",
    href: "https://praveentn.live/learn/concepts/forecast-combination-and-the-diversity-benefit",
  },
  {
    label: "概率校准与 Brier 分数",
    href: "https://stock-prediction.sansmi.org/methodology",
  },
];

function ForecastBlock({ points }: { points: TrendPoint[] }) {
  const memoKey = `${points.length}|${points[0]?.d ?? ""}|${points[points.length - 1]?.d ?? ""}|${points[points.length - 1]?.c ?? ""}`;
  const f = useMemo(
    () => forecast(points),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [memoKey],
  );
  if (!f) return null;
  const rows = [
    { label: "上涨", pct: f.up, color: "var(--up)" },
    { label: "震荡", pct: f.flat, color: "var(--dim)" },
    { label: "下跌", pct: f.down, color: "var(--down)" },
  ];
  return (
    <section aria-label="下一步预测" className="mt-5">
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="text-sm font-semibold">
          下一步预测 · 未来{FORECAST_HORIZON}个交易日
        </h3>
        <span className="shrink-0 text-xs text-[var(--dim)]">多模型集成 · 非投资建议</span>
      </div>
      <div
        className="mt-2 flex h-7 w-full overflow-hidden rounded-full"
        role="img"
        aria-label={`上涨概率 ${f.up}%，震荡概率 ${f.flat}%，下跌概率 ${f.down}%`}
      >
        {rows.map((r) => (
          <div
            key={r.label}
            className="flex items-center justify-center text-xs font-semibold text-white"
            style={{ width: `${r.pct}%`, background: r.color, minWidth: r.pct > 0 ? undefined : 0 }}
          >
            {r.pct >= 12 ? `${r.label} ${r.pct}%` : r.pct >= 7 ? `${r.pct}%` : ""}
          </div>
        ))}
      </div>
      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-[var(--dim)]">
        {rows.map((r) => (
          <span key={r.label} className="tnum">
            <span
              className="mr-1 inline-block h-2 w-2 rounded-full align-middle"
              style={{ background: r.color }}
            />
            {r.label} {r.pct}%
          </span>
        ))}
        <span className="tnum">子模型一致性 {f.agreement}%</span>
      </div>

      <ul className="mt-3 grid gap-x-5 gap-y-2 sm:grid-cols-2" aria-label="子模型投票">
        {f.subs.map((s) => {
          const lean = s.score > 0.12 ? "偏多" : s.score < -0.12 ? "偏空" : "中性";
          const width = Math.abs(s.score) * 50;
          return (
            <li key={s.label} className="flex items-center gap-2 text-xs">
              <span className="w-24 shrink-0 font-medium">{s.label}</span>
              <span
                className="relative h-1.5 min-w-10 flex-1 rounded-full bg-[var(--bg)]"
                role="img"
                aria-label={`${s.label} ${lean}，分数 ${s.score.toFixed(2)}`}
              >
                <span className="absolute left-1/2 top-0 h-full w-px bg-[var(--border)]" />
                <span
                  className="absolute top-0 h-full rounded-full"
                  style={{
                    left: s.score >= 0 ? "50%" : `${50 - width}%`,
                    width: `${width}%`,
                    background: s.score >= 0 ? "var(--up)" : "var(--down)",
                  }}
                />
              </span>
              <span
                className={`tnum w-20 shrink-0 text-right ${
                  s.score === 0 ? "text-[var(--dim)]" : pctClass(s.score)
                }`}
              >
                {lean} · {s.value}
              </span>
            </li>
          );
        })}
      </ul>

      <dl className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
        <div className="rounded-[var(--radius)] bg-[var(--bg)] p-2.5">
          <dt className="text-[11px] text-[var(--dim)]">EWMA 日波动率</dt>
          <dd className="tnum mt-0.5 text-sm font-semibold">{f.volDailyPct.toFixed(2)}%</dd>
        </div>
        <div className="rounded-[var(--radius)] bg-[var(--bg)] p-2.5">
          <dt className="text-[11px] text-[var(--dim)]">
            {FORECAST_HORIZON}日波动区间（±1σ）
          </dt>
          <dd className="tnum mt-0.5 text-sm font-semibold">
            ±{f.sigmaHorizonPct.toFixed(2)}%
          </dd>
        </div>
        <div className="rounded-[var(--radius)] bg-[var(--bg)] p-2.5">
          <dt className="text-[11px] text-[var(--dim)]">历史回测方向命中率</dt>
          <dd className="tnum mt-0.5 text-sm font-semibold">
            {f.backtest?.hitRate !== null && f.backtest?.hitRate !== undefined
              ? `${f.backtest.hitRate}%（${f.backtest.n}次）`
              : f.backtest
                ? `样本不足（${f.backtest.n}次）`
                : "历史不足"}
          </dd>
        </div>
        <div className="rounded-[var(--radius)] bg-[var(--bg)] p-2.5">
          <dt className="text-[11px] text-[var(--dim)]">Brier 分数（越低越好）</dt>
          <dd className="tnum mt-0.5 text-sm font-semibold">
            {f.backtest
              ? `${f.backtest.brier.toFixed(3)} / 基准 ${f.backtest.baseBrier.toFixed(3)}`
              : "—"}
          </dd>
        </div>
      </dl>

      <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">
        九个公开方法的子模型（时间序列动量、均线交叉、MACD、RSI、布林带
        %B、Supertrend、斐波那契回撤、短期反转、Holt
        阻尼趋势）按固定权重平均集成，分数换算为收益分布漂移，震荡区间由
        EWMA/GARCH 式波动率决定（震荡指 10 日涨跌在 ±0.35σ 内）
        {f.backtest
          ? `；概率已按该标的近 ${f.backtest.n} 次走步回测校准（收缩系数 ${f.backtest.shrink}，回测只用当时之前的数据）`
          : "；历史数据不足，未做回测校准"}
        。Supertrend 的 ATR
        用收盘价变动近似（数据源无最高/最低价）；VWAP
        需要成交量、当前数据源没有，未纳入，不用均价冒充。斐波那契证据较弱、权重最低。仅为统计模型估算，不构成投资建议。
      </p>
      <p className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-xs text-[var(--dim)]">
        <span>方法来源：</span>
        {FORECAST_SOURCES.map((s) => (
          <a
            key={s.href}
            href={s.href}
            target="_blank"
            rel="noreferrer"
            className="underline decoration-[var(--border)] underline-offset-2"
          >
            {s.label}
          </a>
        ))}
      </p>
    </section>
  );
}

// ---------- charts ----------

function Sparkline({ values, up }: { values: number[]; up: boolean }) {
  const w = 240;
  const h = 40;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const xFor = (i: number) => (i / Math.max(values.length - 1, 1)) * w;
  const yFor = (v: number) => h - 3 - ((v - min) / span) * (h - 6);
  const line = values
    .map((v, i) => `${xFor(i).toFixed(1)},${yFor(v).toFixed(1)}`)
    .join(" ");
  const color = up ? "var(--up)" : "var(--down)";
  const last = values[values.length - 1] ?? 0;
  return (
    <svg
      viewBox={`0 0 ${w} ${h}`}
      preserveAspectRatio="none"
      role="img"
      aria-label="近30个交易日走势，点击查看大图"
      className="mt-2 h-10 w-full"
    >
      <polygon points={`0,${h} ${line} ${w},${h}`} fill={color} opacity="0.12" />
      <polyline
        points={line}
        fill="none"
        stroke={color}
        strokeWidth="1.8"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <circle cx={w - 2} cy={yFor(last)} r="2.6" fill={color} />
    </svg>
  );
}

function YieldCurve({ points }: { points: Payload["bonds"]["us"] }) {
  const [scrub, setScrub] = useState<number | null>(null);
  const valid = points.filter(
    (p): p is typeof p & { yieldPct: number } => p.yieldPct !== null,
  );
  if (valid.length < 2) {
    return <p className="text-sm text-[var(--dim)]">收益率曲线数据暂缺。</p>;
  }
  const w = 560;
  const h = 180;
  const padX = 36;
  const padTop = 18;
  const padBottom = 30;
  const yields = valid.map((p) => p.yieldPct);
  const minY = Math.min(...yields);
  const maxY = Math.max(...yields);
  const spanY = Math.max(maxY - minY, 0.4);
  const lo = minY - spanY * 0.18;
  const hi = maxY + spanY * 0.18;
  // log-ish x scale so 3个月 doesn't hug the axis
  const xFor = (years: number) =>
    padX +
    ((Math.log(years + 0.25) - Math.log(0.5)) /
      (Math.log(30.25) - Math.log(0.5))) *
      (w - padX * 2);
  const yFor = (v: number) =>
    padTop + (1 - (v - lo) / (hi - lo)) * (h - padTop - padBottom);
  const line = valid
    .map((p) => `${xFor(p.years).toFixed(1)},${yFor(p.yieldPct).toFixed(1)}`)
    .join(" ");
  const active = scrub !== null ? valid[scrub] : undefined;
  const handlePointer = (e: React.PointerEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * w;
    let best = 0;
    let bestDist = Infinity;
    valid.forEach((p, i) => {
      const dist = Math.abs(xFor(p.years) - x);
      if (dist < bestDist) {
        bestDist = dist;
        best = i;
      }
    });
    setScrub(best);
  };
  return (
    <div className="relative">
    <svg
      viewBox={`0 0 ${w} ${h}`}
      role="img"
      aria-label="美国国债收益率曲线，悬停或滑动查看各期限收益率"
      className="w-full touch-pan-y select-none"
      onPointerDown={handlePointer}
      onPointerMove={(e) => {
        if (e.pointerType === "mouse" || e.buttons > 0) handlePointer(e);
      }}
      onPointerLeave={(e) => {
        if (e.pointerType === "mouse") setScrub(null);
      }}
    >
      {[lo, (lo + hi) / 2, hi].map((v) => (
        <g key={v}>
          <line
            x1={padX}
            x2={w - padX}
            y1={yFor(v)}
            y2={yFor(v)}
            stroke="var(--border)"
            strokeWidth="1"
          />
          <text x={4} y={yFor(v) + 4} fontSize="11" fill="var(--dim)">
            {v.toFixed(1)}%
          </text>
        </g>
      ))}
      <polyline
        points={line}
        fill="none"
        stroke="var(--text)"
        strokeWidth="2.2"
        strokeLinejoin="round"
        strokeLinecap="round"
      />
      {valid.map((p, i) => (
        <g key={p.tenor}>
          <circle
            cx={xFor(p.years)}
            cy={yFor(p.yieldPct)}
            r={scrub === i ? 5.5 : 3.5}
            fill="var(--text)"
            stroke="var(--surface)"
            strokeWidth={scrub === i ? 2 : 0}
          />
          <text
            x={xFor(p.years)}
            y={yFor(p.yieldPct) - 9}
            textAnchor="middle"
            fontSize="11.5"
            fontWeight="600"
            fill="var(--text)"
          >
            {p.yieldPct.toFixed(2)}%
          </text>
          <text
            x={xFor(p.years)}
            y={h - 8}
            textAnchor="middle"
            fontSize="11.5"
            fill="var(--dim)"
          >
            {p.tenor}
          </text>
        </g>
      ))}
    </svg>
    {active && (
      <div
        className="tnum pointer-events-none absolute z-10 whitespace-nowrap rounded-lg bg-[var(--text)] px-2.5 py-1.5 text-xs leading-relaxed text-[var(--bg)] shadow-lg"
        style={{
          left: `${Math.min(Math.max((xFor(active.years) / w) * 100, 16), 84)}%`,
          top: `${(yFor(active.yieldPct) / h) * 100}%`,
          transform:
            (yFor(active.yieldPct) / h) * 100 > 40
              ? "translate(-50%, calc(-100% - 12px))"
              : "translate(-50%, 14px)",
        }}
      >
        <div className="opacity-70">
          {active.tenor}
          {active.asOf ? ` · ${formatPointLabel(active.asOf)}` : ""}
        </div>
        <div className="text-sm font-semibold">
          {active.yieldPct.toFixed(2)}%
        </div>
        {active.bpChange !== null && (
          <div
            style={{
              color:
                active.bpChange >= 0
                  ? "var(--up-chip)"
                  : "var(--down-chip)",
            }}
          >
            较上一观测 {active.bpChange > 0 ? "+" : ""}
            {active.bpChange}bp
          </div>
        )}
      </div>
    )}
    </div>
  );
}

// ---------- formatting ----------

function pctClass(pct: number | null): string {
  if (pct === null || pct === 0) return "text-[var(--dim)]";
  return pct > 0 ? "text-[var(--up)]" : "text-[var(--down)]";
}

function formatPct(pct: number): string {
  return `${pct > 0 ? "+" : ""}${pct.toFixed(2)}%`;
}

function formatPrice(v: number): string {
  const abs = Math.abs(v);
  const digits = abs >= 1000 ? 2 : abs >= 10 ? 2 : 4;
  return v.toLocaleString("zh-CN", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

function formatDateCn(dateKey: string): string {
  const [y = 1970, m = 1, d = 1] = dateKey.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  const weekday = new Intl.DateTimeFormat("zh-CN", {
    weekday: "long",
    timeZone: "UTC",
  }).format(date);
  return `${y}年${m}月${d}日 ${weekday}`;
}

function formatTimeCn(iso: string): string {
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(iso));
}

function formatAsOf(asOf: string): string {
  // ISO timestamps (crypto) -> 北京时间; plain date strings pass through.
  if (asOf.includes("T")) return formatTimeCn(asOf);
  return asOf;
}
