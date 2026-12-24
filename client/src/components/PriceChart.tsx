import { LineChart, Line, XAxis, YAxis, Tooltip, ResponsiveContainer, ReferenceLine, Legend } from 'recharts'
import type { PriceRecord } from '../types'
import { readingTime, timeAxis } from '../lib/chart-axis'
import { buildChartData, type WideRow } from '../lib/chart-data'
import { formatMoney, formatMoneyShort } from '../lib/money'

interface Props {
  data: PriceRecord[]
  threshold?: number | null
  /** The tracker's currency (lib/money.ts currencyFor); US dollars if left out. */
  currency?: string
  /** A seller's currency, by its link; the tracker's if left out. */
  currencyOfSeller?: (sellerUrl: string) => string
}

// With more points than this on a line, a dot on each would hide it.
const MOST_DOTS = 60

function formatTime(t: number): string {
  return new Date(t).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })
}

export default function PriceChart({ data, threshold, currency = 'USD', currencyOfSeller }: Props) {
  if (data.length === 0) {
    return (
      <div className="flex items-center justify-center h-64 text-text-muted text-sm">
        No price data yet. Trigger a check to start tracking.
      </div>
    )
  }

  const { rows, sellers, isSingleSeller, linkChanges } = buildChartData(data)
  const currencyOf = (sellerUrl: string | undefined) =>
    sellerUrl && currencyOfSeller ? currencyOfSeller(sellerUrl) : currency
  // The axis carries a currency only when every line is in it; sellers in
  // several stores' currencies share an axis of plain numbers.
  const lineCurrencies = new Set(sellers.length ? sellers.map(s => currencyOf(s.url)) : [currency])
  const axisCurrency = lineCurrencies.size === 1 ? [...lineCurrencies][0] : null

  // Attach display-friendly fields to each row without mutating the original.
  // recharts reads these via dataKey so they need to live on the row object.
  // Once stores are known, readings with none (from a store since removed)
  // have no line, so they don't stretch the axes either.
  const keys = sellers.length ? sellers.map(s => s.key) : ['price']
  const chartData = rows
    .filter(r => keys.some(k => typeof r[k] === 'number'))
    .map(r => ({ ...r, t: readingTime(String(r.scraped_at)) }))
  const axis = timeAxis(chartData[0].t, chartData[chartData.length - 1].t)
  // Line by line: a store with one reading is only a dot.
  const hasDots = (key: string) => chartData.filter(r => typeof (r as WideRow)[key] === 'number').length <= MOST_DOTS

  // Compute Y-axis bounds from all price values across every seller so
  // the chart shows the full spread, not just the first seller's range.
  const allPrices: number[] = []
  for (const row of chartData) {
    for (const k of keys) {
      const v = (row as WideRow)[k]
      if (typeof v === 'number') allPrices.push(v)
    }
  }
  const minPrice = allPrices.reduce((a, b) => Math.min(a, b), Infinity)
  const maxPrice = allPrices.reduce((a, b) => Math.max(a, b), -Infinity)
  const padding = (maxPrice - minPrice) * 0.1 || 1
  const yMin = Math.floor(minPrice - padding)
  const yMax = Math.ceil(maxPrice + padding)

  // Single-seller fast path: render exactly like before multi-seller
  // existed. Preserves the look of trackers that only have one URL.
  const singleSellerDataKey = sellers.length === 1 ? sellers[0].key : 'price'
  const singleSellerColor = sellers.length === 1 ? sellers[0].color : '#6366f1'

  return (
    <ResponsiveContainer width="100%" height={isSingleSeller ? 280 : 320}>
      <LineChart data={chartData} margin={{ top: 5, right: 20, bottom: 5, left: 10 }}>
        <XAxis
          dataKey="t"
          type="number"
          domain={axis.domain}
          ticks={axis.ticks}
          tickFormatter={axis.label}
          stroke="#64748b"
          fontSize={12}
          tickLine={false}
        />
        <YAxis
          domain={[yMin, yMax]}
          stroke="#64748b"
          fontSize={12}
          tickLine={false}
          tickFormatter={(v: number) => (axisCurrency ? formatMoneyShort(v, axisCurrency) : String(v))}
        />
        <Tooltip
          contentStyle={{
            backgroundColor: '#1e293b',
            border: '1px solid #334155',
            borderRadius: '8px',
            color: '#f1f5f9',
            fontSize: '13px',
          }}
          formatter={(value: unknown, name: unknown) => {
            // `name` is the seller key from dataKey; translate it back to
            // the friendly hostname label for the tooltip.
            const seller = sellers.find(s => s.key === name)
            const label = seller?.label || 'Price'
            return [formatMoney(Number(value), currencyOf(seller?.url)), label]
          }}
          labelFormatter={(_label: unknown, payload: unknown) => {
            const items = payload as Array<{ payload: { t: number } }> | undefined
            const t = items?.[0]?.payload?.t
            return t === undefined ? '' : formatTime(t)
          }}
        />
        {linkChanges.map(at => {
          const x = readingTime(at)
          return (
            <ReferenceLine
              key={at}
              x={x}
              stroke="#64748b"
              strokeDasharray="2 4"
              label={{
                value: 'Link changed',
                fill: '#94a3b8',
                fontSize: 12,
                // On the side with room for it.
                position: x > (axis.domain[0] + axis.domain[1]) / 2 ? 'insideTopRight' : 'insideTopLeft',
              }}
            />
          )
        })}
        {threshold && (
          <ReferenceLine
            y={threshold}
            stroke="#f59e0b"
            strokeDasharray="5 5"
            label={{
              value: `Target: ${formatMoneyShort(threshold, currency)}`,
              fill: '#f59e0b',
              fontSize: 12,
              // Inside the plot, so it can't run off the edge: above the line,
              // or below it near the top.
              position: threshold > yMin + (yMax - yMin) * 0.85 ? 'insideTopLeft' : 'insideBottomLeft',
            }}
          />
        )}
        {!isSingleSeller && (
          <Legend
            verticalAlign="bottom"
            iconType="circle"
            wrapperStyle={{ fontSize: '12px', paddingTop: '8px' }}
            formatter={(value: unknown) => {
              // recharts passes the dataKey; translate to hostname label.
              const seller = sellers.find(s => s.key === value)
              return <span style={{ color: '#94a3b8' }}>{seller?.label ?? String(value)}</span>
            }}
          />
        )}
        {isSingleSeller ? (
          <Line
            type="monotone"
            dataKey={singleSellerDataKey}
            stroke={singleSellerColor}
            strokeWidth={2}
            dot={hasDots(singleSellerDataKey) && { fill: singleSellerColor, r: 3 }}
            isAnimationActive={false}
            activeDot={{ r: 5, fill: '#818cf8' }}
            connectNulls
          />
        ) : (
          sellers.map(seller => (
            <Line
              key={seller.key}
              type="monotone"
              dataKey={seller.key}
              name={seller.key}
              stroke={seller.color}
              strokeWidth={2}
              dot={hasDots(seller.key) && { fill: seller.color, r: 3 }}
              isAnimationActive={false}
              activeDot={{ r: 5 }}
              connectNulls
            />
          ))
        )}
      </LineChart>
    </ResponsiveContainer>
  )
}
