# Watchlist C29.1 read-only audit — 3 December 2026

The uploaded brief repeats the existing C29.1 rules. The audit retained their precedence and closed display gaps:

- RESET now reads `RESET {handled + new} · {new} new` in that order.
- Watchlist currency P is authoritative for all card prices, including case-sensitive GBp, TWD and Nordic prefixes. Exchange inference no longer overrides the sheet.
- Archive gap uses sheet E / I − 1, without a history-price fallback.
- The debug table contains every Watchlist row even when search or layer filters narrow the cards.
- A failed history request skips only that ticker's frozen-price check and warns; successful ticker histories remain available.

## Verification

- Full suite: 307 tests passed in 28 files. Added the 24-name 27 November digest fixture, 70→68 Parked fixture, suppression precedence, missing-history handling and currency cases.
- Latest build signal: build OK.
- Signed in as the existing owner in the local preview. `/?debug=segments` opened Watchlist automatically and displayed 129 debug rows.
- Current chips: RESET 7 · 0 new; DATA 3; PARKED 80; suppressed 4. These are current 3 December inputs, not the 27 November acceptance snapshot.
- Show suppressed toggled on successfully; no page errors. Mobile body width equalled viewport width (390px).
- No sheet, database, policy or write-path changes. No publication requested in this upload.

## Release follow-up

Daily digest comparisons remain unverified because the first five weekday digests after deployment have not been supplied. If more than two runs differ, revert to the raw chip labelled `RESET (unfiltered)` as specified. The uploaded historical fixture passes; this does not prove current daily digest parity.