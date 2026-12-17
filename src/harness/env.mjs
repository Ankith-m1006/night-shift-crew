import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const SMTP_HOST = 'smtp.night-shift.test';
const mailHost = /(?:^|_)(?:SMTP|MAIL|EMAIL)(?:_SERVER)?_HOST$/i;
const mailPort = /(?:^|_)(?:SMTP|MAIL|EMAIL)(?:_SERVER)?_PORT$/i;
const credential = /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|PASS|PWD|CREDENTIALS?)(?:_|$)/i;
const selfUrl = /(?:^|_)(?:APP|SITE|SELF|BASE|ORIGIN|NEXTAUTH|AUTH|FRONTEND|PUBLIC)(?:_BASE)?_URL$|^(?:NEXT_PUBLIC_)?(?:APP_)?ORIGIN$/i;

// Treat examples as a list of names, not a dotenv file to execute or copy.
// Only the non-sensitive numeric SMTP port is read from the right hand side.
export async function buildEnv({ workspace, staticMap, baseUrl, backendEnv = {} }) {
  const example = await readFile(join(workspace, '.env.example'), 'utf8');
  const names = new Set(staticMap?.hosts?.env ?? []);
  let smtpPort = 587;
  for (const match of example.matchAll(/^[ \t]*(?:export[ \t]+)?([A-Za-z_]\w*)[ \t]*=([^\r\n]*)/gm)) {
    names.add(match[1]);
    if (mailPort.test(match[1])) {
      const port = Number(/^\s*["']?(\d+)["']?\s*(?:#.*)?$/.exec(match[2])?.[1]);
      if (port >= 1 && port <= 65535) smtpPort = port;
    }
  }
  const local = typeof backendEnv === 'function' ? await backendEnv() : backendEnv;
  const env = Object.create(null), dummySecrets = [];
  for (const name of names) {
    if (Object.hasOwn(local, name)) env[name] = local[name];
    else if (credential.test(name)) {
      env[name] = `nsdummy-${name}-${randomBytes(4).toString('hex')}`;
      dummySecrets.push(env[name]);
    } else if (mailHost.test(name)) env[name] = SMTP_HOST;
    else if (mailPort.test(name)) env[name] = String(smtpPort);
    else if (selfUrl.test(name)) env[name] = baseUrl;
  }
  env.NEXT_TELEMETRY_DISABLED = '1';
  return { env, dummySecrets, smtpHost: SMTP_HOST, smtpPort };
}
