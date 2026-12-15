# Release notes

Every pull request that changes something users can see adds one file here:
`changes/<branch-name>.md`, with one or two plain sentences for users. For
example:

```
Every link in the app is now clickable, and opens in a new tab.
```

When a release is deployed, the notes added since the previous release
become its "What's new". The files stay here as the public history.

Rules:

- Write for users: what changed for them, not how it was built.
- This repository is public. No names, emails, product links, prices, or
  quotes from user feedback. Say "Links in alerts are now clickable", not
  what someone wrote.
- At most 300 characters per note. Plain text: no HTML, no markdown links.
- No note for changes users can't see (refactors, tests, CI).

Feedback items: a commit that fixes an approved feedback item carries the
trailer `Feedback-Id: <number>` (the number only). The deploy marks that item
"Fixed in <version>".
