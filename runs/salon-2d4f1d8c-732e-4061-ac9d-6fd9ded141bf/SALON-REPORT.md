# Salon night report

SHORTENED TICKS: test, not a real night

Started: 2026-12-17T19:04:18.491Z  
Observed through: 2026-12-17T19:08:38.491Z

| Recipient | Notification | Channel | Owed (UTC) | First receipt (UTC) | Delay (ms) | Deliveries | Duplicates |
| --- | --- | --- | --- | --- | ---: | ---: | ---: |
| client-1 | reminder_24h | telegram | 2026-12-17T19:04:48.491Z | still owed | — | 0 | 0 |
| client-1 | reminder_24h | whatsapp | 2026-12-17T19:04:48.491Z | 2026-12-17T19:04:48.602Z | 111 | 1 | 0 |
| client-1 | reminder_24h | viber | 2026-12-17T19:04:48.491Z | 2026-12-17T19:04:48.600Z | 109 | 1 | 0 |
| client-1 | reminder_24h | email | 2026-12-17T19:04:48.491Z | 2026-12-17T19:04:48.714Z | 223 | 1 | 0 |
| client-2 | reminder_24h | telegram | 2026-12-17T19:05:38.491Z | 2026-12-17T19:05:38.584Z | 93 | 1 | 0 |
| client-2 | reminder_24h | whatsapp | 2026-12-17T19:05:38.491Z | still owed | — | 0 | 0 |
| client-2 | reminder_24h | viber | 2026-12-17T19:05:38.491Z | 2026-12-17T19:05:38.585Z | 94 | 1 | 0 |
| client-2 | reminder_24h | email | 2026-12-17T19:05:38.491Z | still owed | — | 0 | 0 |
| client-3 | reminder_24h | telegram | 2026-12-17T19:06:58.491Z | 2026-12-17T19:06:58.550Z | 59 | 1 | 0 |
| client-3 | reminder_24h | whatsapp | 2026-12-17T19:06:58.491Z | 2026-12-17T19:06:58.551Z | 60 | 1 | 0 |
| client-3 | reminder_24h | viber | 2026-12-17T19:06:58.491Z | 2026-12-17T19:06:58.550Z | 59 | 1 | 0 |
| client-3 | reminder_24h | email | 2026-12-17T19:06:58.491Z | still owed | — | 0 | 0 |

## Still owed

- client-1/reminder_24h/telegram
- client-2/reminder_24h/whatsapp
- client-2/reminder_24h/email
- client-3/reminder_24h/email

## Outage windows

All channels are included. “After” counts receipts from the end of that window through the observation cutoff.

### telegram-down (api.telegram.org: http500)

2026-12-17T19:04:48.491Z to 2026-12-17T19:05:18.491Z (end exclusive)

- During: client-1/reminder_24h/whatsapp ×1, client-1/reminder_24h/viber ×1, client-1/reminder_24h/email ×1
- After: client-2/reminder_24h/telegram ×1, client-2/reminder_24h/viber ×1, client-3/reminder_24h/telegram ×1, client-3/reminder_24h/whatsapp ×1, client-3/reminder_24h/viber ×1

### whatsapp-timeout (graph.facebook.com: timeout)

2026-12-17T19:05:38.491Z to 2026-12-17T19:05:58.491Z (end exclusive)

- During: client-2/reminder_24h/telegram ×1, client-2/reminder_24h/viber ×1
- After: client-3/reminder_24h/telegram ×1, client-3/reminder_24h/whatsapp ×1, client-3/reminder_24h/viber ×1

### viber-refused (chatapi.viber.com: refused)

2026-12-17T19:06:18.491Z to 2026-12-17T19:06:28.491Z (end exclusive)

- During: none
- After: client-3/reminder_24h/telegram ×1, client-3/reminder_24h/whatsapp ×1, client-3/reminder_24h/viber ×1

### email-reset (smtp.night-shift.test: reset)

2026-12-17T19:06:58.491Z to 2026-12-17T19:07:11.824Z (end exclusive)

- During: client-3/reminder_24h/telegram ×1, client-3/reminder_24h/whatsapp ×1, client-3/reminder_24h/viber ×1
- After: none

### telegram-slow (api.telegram.org: slow)

2026-12-17T19:07:38.491Z to 2026-12-17T19:07:58.491Z (end exclusive)

- During: none
- After: none
