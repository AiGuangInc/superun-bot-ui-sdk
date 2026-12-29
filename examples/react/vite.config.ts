import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { createBotHttpTransport } from '@superun/bot/core';

function allowedRuntimeRoute(url: string, method: string | undefined, botId: string, groupId: string) {
  const queryOffset = url.indexOf('?');
  const pathname = queryOffset === -1 ? url : url.slice(0, queryOffset);
  const groups = new URLSearchParams(queryOffset === -1 ? '' : url.slice(queryOffset + 1)).getAll('group_id');
  const read = method === 'GET';
  const write = method === 'POST';
  const group = /^\/bot-api\/group\/(grp_[a-f0-9]{32})\/(group-events|group-stream|messages)$/.exec(pathname);
  if (group) {
    return group[1] === groupId && groups.length === 0 && (group[2] === 'messages' ? write : read);
  }
  const bot = /^\/bot-api\/bots\/(bot_[a-f0-9]{32})\/(.+)$/.exec(pathname);
  if (!bot) return false;
  const route = bot[2]!;
  const connector = /^conversations\/[^/]+\/connector-cards\/[^/]+\/action$/.test(route);
  const file = /^conversations\/[^/]+\/files\/[^/]+\/content$/.test(route);
  if (groups.length) {
    if (!groupId || groups.length !== 1 || groups[0] !== groupId) return false;
    return (read && (file || connector)) || (write && (connector || /^conversations\/[^/]+\/(messages|stop)$/.test(route)));
  }
  if (bot[1] !== botId) return false;
  const conversation = /^(prepare|conversations(?:\/[^/]+(?:\/(?:events(?:\/stream)?|bot-events|bot-stream|messages|stop))?)?)$/.test(route);
  return (read && (conversation || connector || file)) || (write && (conversation || connector));
}

export function createExampleConfig(hostHeaders?: (env: Record<string, string>) => Record<string, string> | undefined) {
  return defineConfig(({ mode }) => {
    const env = loadEnv(mode, process.cwd(), '');
    const botId = env.BOT_ID ?? '';
    const allowedBot = /^bot_[a-f0-9]{32}$/.test(botId) ? botId : '';
    const groupId = env.BOT_GROUP_ID ?? '';
    const allowedGroup = /^grp_[a-f0-9]{32}$/.test(groupId) ? groupId : '';
    // Optional host data captured from the Bot management API when provisioning the local test group.
    const roster = join(process.cwd(), '.local', allowedGroup + '.json');
    const profiles = allowedGroup && existsSync(roster) ? JSON.parse(readFileSync(roster, 'utf8')) : [];
    const externalId = env.BOT_EXTERNAL_ID || 'sdk-example';
    const gateway = env.BOT_GATEWAY_URL?.replace(/\/$/, '');
    const extraHeaders = hostHeaders?.(env);
    const owner = gateway && env.BOT_OWNER_KEY ? createBotHttpTransport({
      baseUrl: gateway + '/bot-runtime',
      headers: { Authorization: `Bearer ${env.BOT_OWNER_KEY}`, ...extraHeaders },
    }) : null;

    return {
      // The workspace SDK also has React 19 for its tests; the consumer example owns React 18.2.
      resolve: { dedupe: ['react', 'react-dom'] },
      plugins: [react({
        // The entry mounts the root and the built SDK owns shared Context. Reload them as one page.
        include: /\/examples\/react\/src\/components\/.*\.[jt]sx?$/,
      }), {
        name: 'local-bot-proxy-boundary',
        configureServer(server) {
          server.middlewares.use('/bot-token', async (req, res) => {
            res.setHeader('Content-Type', 'application/json');
            res.setHeader('Cache-Control', 'no-store');
            if (req.method !== 'POST') {
              res.statusCode = 405;
              res.end();
              return;
            }
            const origin = req.headers.origin;
            if (origin && origin !== `http://${req.headers.host}`) {
              res.statusCode = 403;
              res.end();
              return;
            }
            if (!owner || !(allowedBot || allowedGroup)) {
              res.statusCode = 503;
              res.end(JSON.stringify({ detail: 'Configure the example server environment first' }));
              return;
            }
            try {
              // This loopback example uses one server-configured identity. A deployed host derives it from its verified login.
              const identity = await owner.resolveIdentity({ externalId });
              const { key, expiresAt } = await owner.issueIdentityKey(identity.identityId, {
                botIds: allowedBot ? [allowedBot] : [],
                groupIds: allowedGroup ? [allowedGroup] : [],
              });
              res.end(JSON.stringify({ key, expiresAt }));
            } catch {
              res.statusCode = 502;
              res.end(JSON.stringify({ detail: 'Temporary token exchange failed' }));
            }
          });
          server.middlewares.use((req, res, next) => {
            if (!req.url?.startsWith('/bot-api')) return next();
            if (!(allowedBot || allowedGroup) || !gateway) {
              res.statusCode = 503;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ detail: 'Configure the example server environment first' }));
              return;
            }
            if (!req.headers.authorization?.startsWith('Bearer bot_ik_') ||
                !allowedRuntimeRoute(req.url, req.method, allowedBot, allowedGroup)) {
              res.statusCode = 403;
              res.end();
              return;
            }
            next();
          });
        },
      }],
      define: {
        __BOT_ID__: JSON.stringify(allowedBot),
        __BOT_GROUP_ID__: JSON.stringify(allowedGroup),
        __BOT_PROFILES__: JSON.stringify(profiles.map(({ botId, name, avatar }: { botId: string; name?: string; avatar?: object }) => ({ botId, name, avatar }))),
        __BOT_HAS_TOKEN_SERVER__: JSON.stringify(Boolean(owner)),
        __BOT_EXTERNAL_ID__: JSON.stringify(externalId),
        __BOT_RUNTIME_URL__: JSON.stringify(env.BOT_BROWSER_RUNTIME_URL || '/bot-api'),
      },
      server: {
        host: '127.0.0.1',
        proxy: gateway ? {
          '/bot-api': {
            target: gateway,
            changeOrigin: true,
            rewrite: path => '/bot-runtime' + path.slice('/bot-api'.length),
            headers: { 'Accept-Encoding': 'identity', ...extraHeaders },
          },
        } : undefined,
      },
    };
  });
}

export default createExampleConfig();
