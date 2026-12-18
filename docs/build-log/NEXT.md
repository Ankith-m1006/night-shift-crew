# Next step (18 Dec 2026, 16:20 IST)

Ankith approved the 6.5-hour salon night for tonight (18 Dec, Bengaluru). START ONLY after Ankith confirms in the coordinating chain that the Mac is on AC power, the lid is open and the internet is stable. Do not change power settings.

## Start (one command, from the night-shift-crew folder)

```sh
cd ~/night-shift-crew && (colima status >/dev/null 2>&1 || colima start --cpu 4 --memory 6 --disk 40) && (cd ~/night-shift-smoke/pronto && supabase status >/dev/null 2>&1 || supabase start) && nohup node bin/bad-night.mjs salon --pair --scenario=scenarios/pronto/salon-night.json --patch=runs/fix-f88990b0-f83c-45e6-a766-e59fdbb5b2da/fix.patch --patch-status="NOT PROVEN (rejudge-36f687dc)" > /tmp/salon-night.out 2>&1 &
```

- 6.5 h of real 15-minute ticks (27 ticks), 15 clients, 5 outages. The original app and fix-f88990b0 run side by side.
- The report title names the patch and "NOT PROVEN (rejudge-36f687dc)".
- The runner starts its own caffeinate. nohup keeps it running if the terminal window closes.
- No model calls, so no spend.

## Resume (after a crash, sleep or network gap)

Get the run id from the first line of /tmp/salon-night.out, then run the same command with that run id appended. Missed ticks are logged as gaps with their length, and orphaned servers are cleaned up (tested in runs/salon-ff69790d).

## State
- Head after 42e266e. Gate green on 26190ca. Spend: $13.88 of $15.
- fix-f88990b0: not proven (rejudge-36f687dc). Under http500 the failure response still says "sent":0 while messages went out (R6).
