# Overnight, the crew tested scheduled reminders during outages.

## The night
Started: 19 Dec 2026, 9:18 pm IST · ended: 20 Dec 2026, 3:48 am IST
Duration: 6.5 hours · ticks: 26 run / 26 planned · 0 missed
verify-log: pass (82 entries)

## Score
**original:** 50 delivered / 60 owed
**patched:** 58 delivered / 60 owed

Outage losses (owed reminders with no delivery during each scheduled outage):
- telegram-down — original: client-2 / telegram, client-3 / telegram
- telegram-down — patched: none recorded as lost
- whatsapp-timeout — original: client-5 / whatsapp, client-5 / email, client-6 / whatsapp, client-6 / email
- whatsapp-timeout — patched: client-5 / whatsapp, client-6 / whatsapp
- viber-refused — original: client-7 / viber, client-8 / viber
- viber-refused — patched: none recorded as lost
- email-reset — original: client-10 / email, client-11 / email
- email-reset — patched: none recorded as lost
- telegram-slow — original: none recorded as lost
- telegram-slow — patched: none recorded as lost

## Fixed overnight vs still broken
Fixed overnight: client-2 / telegram, client-3 / telegram, client-5 / email, client-6 / email, client-7 / viber, client-8 / viber, client-10 / email, client-11 / email.
Still broken: client-5 / whatsapp, client-6 / whatsapp.
Proof status: NOT PROVEN (rejudge-36f687dc)

## Needs a human today
- Check shared loss: client-5 / whatsapp.
- Check shared loss: client-6 / whatsapp.

---
Run: salon-351afa70-ab5b-417e-b84a-30e40c922c1b · log entries: 82 · model spend: $0 recorded
