import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'
import type { NotificationHistoryRow } from '../api'
import { SafeLink } from './SafeLink'
import { STORE_REMOVED, alertAlso, alertSavings, alertSentAt, alertStore, alertTarget, alertWhy, channelName } from '../lib/alert-history'
import { priceLabel } from '../lib/condition'
import { formatMoney } from '../lib/money'

interface Props {
  alerts: NotificationHistoryRow[]
  currencyOf: (alert: NotificationHistoryRow) => string
  /** Name each alert's item; leave out on the item's own page. */
  showItem?: boolean
}

const WITH_ITEM = 'xl:grid-cols-[9.75rem_minmax(0,1.4fr)_minmax(0,1fr)_9rem_5.5rem_6rem_6rem_5.25rem]'
const WITHOUT_ITEM = 'xl:grid-cols-[10.5rem_minmax(0,1.3fr)_minmax(0,1.1fr)_7rem_6rem_6rem_6rem]'

/** What a value is: words on a card, where the wide list has a heading (still read aloud there). */
function Label({ children }: { children: ReactNode }) {
  return <span className="text-text-muted font-normal xl:sr-only">{children} </span>
}

/**
 * Past alerts, newest first: one card each, or one line each under headings
 * on a wide screen. The same cells serve both, put in column order there.
 */
export function AlertList({ alerts, currencyOf, showItem = false }: Props) {
  const columns = showItem ? WITH_ITEM : WITHOUT_ITEM
  return (
    <div className="text-sm">
      <div aria-hidden="true" className={`hidden xl:grid ${columns} gap-x-4 px-4 py-3 text-xs font-medium text-text-muted border-b border-border`}>
        <span>Sent</span>
        {showItem && <span>Item</span>}
        <span>Why</span>
        <span>Store</span>
        <span>Sent by</span>
        <span className="text-right">Price</span>
        <span className="text-right">Target</span>
        <span className="text-right">Savings</span>
      </div>
      <ul>
        {alerts.map(a => {
          const currency = currencyOf(a)
          const target = alertTarget(a)
          const savings = alertSavings(a)
          const store = alertStore(a)
          // On a card the cells pair up, left and right, in this order.
          const cells = [
            showItem && (
              <div key="item" className="min-w-0 break-words xl:order-2">
                <Link to={`/tracker/${a.tracker_id}`} className="text-text hover:text-primary no-underline font-medium">{a.tracker_name}</Link>
              </div>
            ),
            !showItem && <WhyCell key="why" alert={a} />,
            <div key="price" className="text-right font-semibold xl:order-6"><Label>Price</Label><span>{formatMoney(a.price, currency)}</span>
              {priceLabel(a.condition) && <div className="text-xs font-normal text-text-muted">{priceLabel(a.condition)}</div>}
            </div>,
            showItem && <WhyCell key="why" alert={a} />,
            !showItem && <StoreCell key="store" url={a.seller_url} store={store} />,
            <div key="target" className="text-right text-text-muted xl:order-7">
              {target !== null && <><Label>Target</Label><span>{formatMoney(target, currency)}</span></>}
            </div>,
            showItem && <StoreCell key="store" url={a.seller_url} store={store} />,
            !showItem && <ChannelCell key="channel" channel={a.channel} />,
            <div key="savings" className="text-right text-success xl:order-8">
              {savings !== null && <><Label>Savings</Label><span>{formatMoney(savings, currency)}</span></>}
            </div>,
            showItem && <ChannelCell key="channel" channel={a.channel} />,
            <div key="sent" className={`text-text-muted xl:order-1 ${showItem ? 'text-right xl:text-left' : ''}`}>{alertSentAt(a.sent_at)}</div>,
          ]
          return (
            <li
              key={a.id}
              className={`grid grid-cols-[minmax(0,1fr)_auto] ${columns} gap-x-4 gap-y-1 px-4 py-3 border-b border-border/50 last:border-b-0`}
            >
              {cells}
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function WhyCell({ alert }: { alert: NotificationHistoryRow }) {
  const also = alertAlso(alert)
  return (
    <div className="min-w-0 xl:order-3">
      {alertWhy(alert)}
      {also && <div className="text-xs text-text-muted">{also}</div>}
    </div>
  )
}

function StoreCell({ url, store }: { url: string | null; store: string | null }) {
  return (
    <div className="min-w-0 break-words text-text-muted xl:order-4">
      {store && url ? <SafeLink href={url} className="hover:text-primary hover:underline">{store}</SafeLink> : store ?? STORE_REMOVED}
    </div>
  )
}

function ChannelCell({ channel }: { channel: string | null }) {
  return <div className="min-w-0 text-text-muted xl:order-5"><Label>Sent by</Label><span>{channelName(channel)}</span></div>
}
