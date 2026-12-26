import { useQuery } from "@tanstack/react-query";
import { api } from "./api";
import { Glance, List, WidgetFrame, type ListItem } from "./widget-kit";

export function Widget() {
  const daily = useQuery({
    queryKey: ["daily", "latest"],
    queryFn: () => api.getDaily({}),
  });
  const payload = daily.data?.snapshot?.payload;

  if (!payload) {
    return (
      <WidgetFrame>
        <Glance label="金融日报" value="—" caption="打开看板生成今日日报" />
      </WidgetFrame>
    );
  }

  const pct = (v: number | null | undefined) =>
    v === null || v === undefined ? "" : `${v > 0 ? "+" : ""}${v.toFixed(2)}%`;
  const price = (v: number | null | undefined) =>
    v === null || v === undefined
      ? "—"
      : v.toLocaleString("zh-CN", { maximumFractionDigits: 2 });
  const us10y = payload.bonds.us.find((b) => b.tenor === "10年期");
  const spx = payload.us[0] ?? payload.others.find((q) => q.key === "gb_inx");
  const nasdaq =
    payload.us.find((q) => q.key === "gb_ixic") ??
    payload.others.find((q) => q.key === "gb_ixic");

  // 固定顺序：美股 → 黄金 → 美债 → 白银 → 其他。
  const moduleRank: Record<string, number> = {
    us: 0, gold: 1, bonds: 2, silver: 3, crypto: 4, aShares: 5, hk: 6, others: 7,
  };
  const majorFlow = (payload.fundFlows?.items ?? [])
    .filter((i) => i.level === "major" && i.netAmount !== null)
    .sort(
      (a, b) =>
        (moduleRank[a.module] ?? 8) - (moduleRank[b.module] ?? 8) ||
        Math.abs(b.netAmount ?? 0) - Math.abs(a.netAmount ?? 0),
    )[0];
  const flowWord = (i: NonNullable<typeof majorFlow>) =>
    i.kind === "netflow"
      ? (i.netAmount ?? 0) >= 0
        ? "净流入"
        : "净流出"
      : i.kind === "position"
        ? (i.netAmount ?? 0) >= 0
          ? "机构净增持"
          : "机构净减持"
        : (i.netAmount ?? 0) >= 0
          ? "资金入场"
          : "资金撤出";
  const flowCur = (i: NonNullable<typeof majorFlow>) =>
    i.currency === "CNY" ? "亿元" : i.currency === "HKD" ? "亿港元" : "亿美元";

  const items: ListItem[] = [
    ...(majorFlow
      ? [
          {
            id: "fund-flow",
            title: majorFlow.label.replace("期货机构持仓", "机构持仓"),
            detail: `重大资金${flowWord(majorFlow)} ${Math.abs(majorFlow.netAmount ?? 0).toFixed(1)} ${flowCur(majorFlow)}`,
          },
        ]
      : []),
    {
      id: "spx",
      title: "标普500",
      detail: `${price(spx?.price)} ${pct(spx?.changePct)}`,
    },
    {
      id: "nasdaq",
      title: "纳斯达克综合",
      detail: `${price(nasdaq?.price)} ${pct(nasdaq?.changePct)}`,
    },
    {
      id: "gold",
      title: "伦敦金",
      detail: `${price(payload.gold[0]?.price)} ${pct(payload.gold[0]?.changePct)}`,
    },
    {
      id: "us10y",
      title: "美债10年期",
      detail:
        us10y?.yieldPct != null
          ? `${us10y.yieldPct.toFixed(2)}%${us10y.asOf ? ` · ${us10y.asOf.slice(5)}` : ""}`
          : "—",
    },
    {
      id: "silver",
      title: "伦敦银",
      detail: `${price(payload.silver[0]?.price)} ${pct(payload.silver[0]?.changePct)}`,
    },
    {
      id: "btc",
      title: "比特币",
      detail: `${price(payload.crypto[0]?.price)} ${pct(payload.crypto[0]?.changePct)}`,
    },
  ];

  return (
    <WidgetFrame>
      <List title={`金融日报 · ${payload.dateKey.slice(5)}`} items={items} empty="暂无数据" />
    </WidgetFrame>
  );
}
