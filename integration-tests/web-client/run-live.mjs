import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const [scenario, invite] = process.argv.slice(2);
let url;
try { url = new URL(invite); } catch { /* usage below */ }
if (!['2.9', '2.12', '2.13'].includes(scenario) || !url ||
    !['http:', 'https:'].includes(url.protocol) ||
    !(url.searchParams.get('invite') || url.searchParams.get('code') || /^\/rooms\/[^/]+\/?$/.test(url.pathname))) {
  console.error('Запуск: npm run test:live -- 2.13 "http://192.168.0.15:6661/?invite=КОД"');
  process.exit(1);
}
if (url.searchParams.get('demo') === '1' || url.hash === '#demo') {
  console.error('Нужна ссылка на реальную комнату, не демо.');
  process.exit(1);
}
const inviteCode = url.searchParams.get('invite') || url.searchParams.get('code') || url.pathname.split('/').filter(Boolean).at(-1);
if (/[\^\s\x00-\x1f]/.test(inviteCode)) {
  console.error('В код приглашения попали лишние символы. Перевставь ссылку без ^V (в Git Bash: Shift+Insert или через ПКМ).');
  process.exit(1);
}
const result = spawnSync(process.execPath, [
  fileURLToPath(new URL('../node_modules/@playwright/test/cli.js', import.meta.url)),
  'test', 'web-client/live.spec.ts', '--grep', `${scenario.replace('.', '\\.')} LAN`,
  '--workers=1', '--headed', '--trace=off'
], {
  cwd: fileURLToPath(new URL('../', import.meta.url)), stdio: 'inherit',
  env: { ...process.env, PLOTINA_LIVE: '1', PLOTINA_TEST_URL: url.origin, PLOTINA_INVITE_URL: url.href }
});
if (result.error) console.error(result.error.message);
process.exit(result.status ?? 1);
