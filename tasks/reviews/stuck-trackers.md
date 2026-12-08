# Quarterly stuck-tracker audit

Per-seller URLs can stop producing prices and stay that way. Since migration
v23 (2026-12) a seller that fails `maxConsecutiveFailures` checks in a row, or
whose listing is gone (HTTP 404/410), goes `status='dormant'`: the scheduler
retries it after 1 day, then 3, then every 7 days, and a success puts it back
to `active`. `failure_kind` records why the last check failed
(`listing_gone`, `captcha`, `blocked`, `no_price`, `timeout`, `network`).
WAF-blocked sellers sit in `status='blocked'` and are not retried at all.

Before v23 this playbook looked for sellers in `status='error'`, a value the
scheduler never sets, so that query always came back empty (issue #78).

Examples of what gets stuck:

- A retailer URL stops existing because the product was discontinued: the
  seller goes dormant as `listing_gone` and retries weekly forever.
- A retailer WAF blanket-blocks our egress IP (see Home Depot / Best Buy): the
  seller flips to `status='blocked'` and the scheduler stops checking it.
- A retailer redesigns its DOM and no strategy finds the price any more: the
  seller goes dormant as `no_price` until someone updates the URL or supplies
  a CSS selector via the element picker.

The quarterly audit asks: *do these stuck rows still represent something you
care about?* The answer is usually "no, just delete them." This review surfaces
the candidates so you can prune in one batch instead of one-off whenever you
happen to notice.

## Commands

```bash
# Dormant sellers with no successful price in > 90 days, grouped by cause.
# These have been retrying weekly for months; you've probably forgotten them.
ssh root@192.168.1.166 'sqlite3 /opt/price-tracker/data/price-tracker.db "
  SELECT tu.failure_kind, tu.id AS seller_id, t.id AS tracker_id, t.name, tu.url,
         tu.last_error, tu.dormant_step, tu.next_retry_at, (SELECT MAX(ph.scraped_at) FROM price_history ph WHERE ph.tracker_url_id = tu.id) AS last_success
  FROM tracker_urls tu
  JOIN trackers t ON t.id = tu.tracker_id
  WHERE tu.status = \"dormant\"
    AND COALESCE((SELECT MAX(ph.scraped_at) FROM price_history ph WHERE ph.tracker_url_id = tu.id), tu.created_at) < datetime(\"now\", \"-90 days\")
  ORDER BY tu.failure_kind, last_success;
"'

# Every currently failing seller, counted by cause (dormant or not)
ssh root@192.168.1.166 'sqlite3 /opt/price-tracker/data/price-tracker.db "
  SELECT failure_kind, status, COUNT(*) AS sellers
  FROM tracker_urls
  WHERE failure_kind IS NOT NULL
  GROUP BY failure_kind, status
  ORDER BY sellers DESC;
"'

# All sellers in 'blocked' state (Akamai / Cloudflare IP-level rejection)
ssh root@192.168.1.166 'sqlite3 /opt/price-tracker/data/price-tracker.db "
  SELECT tu.id AS seller_id, t.id AS tracker_id, t.name, tu.url, tu.last_checked_at
  FROM tracker_urls tu
  JOIN trackers t ON t.id = tu.tracker_id
  WHERE tu.status = \"blocked\"
  ORDER BY tu.last_checked_at;
"'

# Trackers whose AGGREGATE status is 'error': no seller is active (every one
# is dormant, errored or blocked), so the whole tracker is broken.
ssh root@192.168.1.166 'sqlite3 /opt/price-tracker/data/price-tracker.db "
  SELECT id, name, last_error, last_checked_at, consecutive_failures
  FROM trackers
  WHERE status = \"error\"
  ORDER BY last_checked_at;
"'

# Trackers with no scrape in > 14 days. Manually paused and purchased
# trackers are expected here and left out; anything else is being skipped.
ssh root@192.168.1.166 'sqlite3 /opt/price-tracker/data/price-tracker.db "
  SELECT id, name, status, last_checked_at
  FROM trackers
  WHERE (last_checked_at < datetime(\"now\", \"-14 days\") OR last_checked_at IS NULL)
    AND status NOT IN (\"paused\", \"purchased\")
  ORDER BY last_checked_at;
"'

# Should be empty: sellers in the legacy auto-paused state. v23 moved them
# all to dormant and nothing writes it any more.
ssh root@192.168.1.166 'sqlite3 /opt/price-tracker/data/price-tracker.db "
  SELECT id, tracker_id, url FROM tracker_urls WHERE status = \"paused\";
"'
```

## Findings checklist

For each row in each query above, decide:

- [ ] **Delete** — the product is gone, the tracker is irrelevant. One
      `DELETE FROM tracker_urls WHERE id = ?` (or via the UI's red trash icon).
- [ ] **Replace URL** — same product, retailer redesigned the page. Update
      the seller URL or add a new seller via TrackerDetail.
- [ ] **Re-pick selector** — auto-extraction broken for this page. Use the
      browser-extension element picker to generate a CSS selector and save
      it to `trackers.css_selector`.
- [ ] **Keep blocked** — Home Depot / Best Buy will stay blocked indefinitely.
      The seller sits as a dormant record. Fine.
- [ ] **Manual Check Now** — for blocked sellers, run one manual check to see
      if the WAF block lifted. If it did, the seller flips back to `active`.

Summarize in the findings comment:
- N dormant sellers deleted (by failure_kind)
- N blocked sellers left as-is (still relevant)
- N URLs replaced
- N selectors re-picked

## When to consider longer-term changes

- **> 20 dormant `no_price` sellers piling up between audits:** the auto-extraction
  pipeline has decayed. Look at which retailers are over-represented — likely
  one or two domains where the DOM changed. Time to add a new strategy or
  fixture.
- **More than 2 blocked retailers:** Akamai is targeting our IP class. Either
  rotate the egress IP, or invest in a residential proxy for known-blocked
  retailers.
- **Tracker has 5+ historical sellers, all errored:** the product itself is
  probably discontinued. Pause the tracker (a manual pause is never
  auto-retried) instead of cycling through new retailers indefinitely.
