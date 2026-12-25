# App keys

Another app can add items for a user with an app key. The user makes one in Settings, under "App keys", gives it a name and copies it once. It works for a year, or until they remove it there.

The items it adds are private: they never show on public pages, and nobody but their owner sees them. Their pages are only read at public addresses. A key can look up and undo what was added with it, and nothing else.

## Calls

Send the key in the header `X-App-Key`. `ref` is the other app's own name for one add: 8 to 80 letters, digits, `-` or `_`. Use a new one for each add, and the same one when sending that add again.

| Call | What it does |
| --- | --- |
| `PUT /api/app/items/:ref` | Adds an item. Body: `{ "link": "https://...", "target": 20, "currency": "USD" }`. Leave out both `target` and `currency` for a target 10% below the first price read. |
| `GET /api/app/items/:ref` | Looks it up. |
| `DELETE /api/app/items/:ref` | Undoes it, unless its owner changed something on it since. |

Sending the same add again never makes a second item. An Undo that arrives before its add stops that add.

## Answers

Every answer has `state` and `key_works_until`:

- `added`: with `reading` (`waiting`, `read`, `sold_out`, or `cant_read` with a `reason`), `price` (the last one read), `currency`, `target`, `target_state` (`waiting`, `set`, `none`, or `other_currency` when the target sent was in another currency than the shop's and was taken off) and `item_url`, the item's page for its owner.
- `already_there`: the user has this product already. Nothing was added, and an Undo changes nothing.
- `removed`: its owner deleted it.
- `undone`, or `never_added` for an Undo of something that was never added.

The price is read shortly after the add, not during the call.

A refusal has `error`, a sentence, and `code`:

| Code | Status | |
| --- | --- | --- |
| `bad_request` | 400 | |
| (none) | 401 | The key is missing, unknown, removed or has ended, or its account is paused. |
| `key` | 401 | The key stopped working during the call. |
| `not_found` | 404 | Nothing was added under this ref. |
| `different_content` | 409 | The ref was used for another link or target. |
| `touched` | 409 | Its owner changed the item, so it stays. |
| `link_not_allowed`, `shop_not_readable`, `other_currency` | 422 | |
| `daily_limit`, `too_many_calls` | 429 | Too many adds or undos in a day, or too many calls at once. Try again after `Retry-After` seconds. |
