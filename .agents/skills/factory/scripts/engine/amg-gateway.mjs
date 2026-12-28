import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

export function amgGatewayUrl(env = process.env) {
  let gateway = env.AMG_URL?.trim();
  if (!gateway) {
    const config = env.AMG_CLIENT_CONFIG || resolve(homedir(), '.amg/client.json');
    if (existsSync(config)) {
      try {
        gateway = JSON.parse(readFileSync(config, 'utf8')).url?.trim();
      } catch {
        gateway = undefined;
      }
    }
  }
  gateway ||= 'http://127.0.0.1:17890';
  return gateway.includes('://') ? gateway : `http://${gateway}`;
}
