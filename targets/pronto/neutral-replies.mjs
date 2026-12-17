// Minimum successful JSON consumed by the pinned Pronto send clients; not provider emulators.
export const prontoNeutralReplies = {
  'api.telegram.org': { ok: true },            // lib/telegram.ts tests json.ok
  'chatapi.viber.com': { status: 0 },          // lib/viber.ts requires numeric zero
  'graph.facebook.com': {},                    // lib/whatsapp.ts parses JSON, then tests HTTP success
  'api.resend.com': { id: 'synthetic-email' }, // lib/mailer.ts returns the SDK data.id
};
