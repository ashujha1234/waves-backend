/**
 * PM2 process file. Runs all seven services, on a shared machine or inside a
 * single Azure App Service container.
 *
 *   npm start                            pm2-runtime in the foreground (what Azure runs)
 *   npx pm2 start ecosystem.config.cjs   in the background on a VM / shared machine
 *   npx pm2 logs                         all logs; `npx pm2 logs user` for one
 *
 * Environment variables
 * ---------------------
 * Locally every service reads the .env beside its package.json (dotenv uses cwd,
 * so cwd must stay the service folder).
 *
 * On Azure App Service there are no .env files: everything comes from App
 * Settings, and every App Setting reaches every process. That breaks two things,
 * both handled here:
 *
 * 1. PORT. Azure sets PORT for the one port it exposes, and dotenv never
 *    overrides a variable that is already set, so all seven services would try
 *    to listen on it. Each service gets its port pinned below; only the gateway
 *    takes Azure's PORT.
 *
 * 2. Values that differ per service, MONGO_URI above all. Put them in App
 *    Settings with the service's prefix and a double underscore:
 *
 *      AUTH__MONGO_URI      becomes MONGO_URI for auth-service only
 *      USER__MONGO_URI      becomes MONGO_URI for user-service only
 *
 *    Prefixes: GATEWAY, AUTH, USER, HOTSPOT, FEED, NOTIFY, CHAT. A setting with
 *    no prefix (JWT_ACCESS_SECRET, INTERNAL_API_KEY, NODE_ENV) goes to all of
 *    them, which is what the shared secrets need.
 */
const scoped = (prefix) => {
  const marker = `${prefix}__`;
  const out = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith(marker)) out[key.slice(marker.length)] = value;
  }
  return out;
};

/**
 * ffmpeg / ffprobe. feed-service ships them as npm binaries (ffmpeg-static,
 * ffprobe-static); chat-service shells out to whatever FFMPEG_PATH names, and
 * the App Service image has no system ffmpeg. So chat borrows feed's binaries.
 * A zip deploy can drop the executable bit, hence the chmod.
 */
const fs = require('node:fs');
const path = require('node:path');

const mediaBinaries = () => {
  const out = {};
  const feedModules = path.join(__dirname, 'services/feed-service/node_modules');
  const resolve = (pkg, pick) => {
    try {
      const file = pick(require(path.join(feedModules, pkg)));
      if (file && fs.existsSync(file)) {
        try { fs.chmodSync(file, 0o755); } catch { /* read-only file system: leave it */ }
        return file;
      }
    } catch { /* feed-service not installed yet */ }
    return null;
  };
  const ffmpeg = resolve('ffmpeg-static', (m) => m);
  const ffprobe = resolve('ffprobe-static', (m) => m.path);
  if (ffmpeg && !process.env.FFMPEG_PATH) out.FFMPEG_PATH = ffmpeg;
  if (ffprobe && !process.env.FFPROBE_PATH) out.FFPROBE_PATH = ffprobe;
  return out;
};

const service = ({ name, dir, prefix, port, nodeArgs, extraEnv = {} }) => ({
  name,
  cwd: `${__dirname}/services/${dir}`,
  script: 'src/server.js',
  ...(nodeArgs ? { node_args: nodeArgs } : {}),
  env: { ...extraEnv, ...scoped(prefix), PORT: String(port) },
  autorestart: true,
  // Back off 1s, 1.5s, 2.25s… up to 15s, so a dead Atlas link is not hammered;
  // resets once the process stays up.
  exp_backoff_restart_delay: 1000,
  max_restarts: 1000,
  min_uptime: '10s',
  kill_timeout: 5000,
  time: true,
});

module.exports = {
  apps: [
    // DEP0060 (util._extend) comes from http-proxy 1.18.1 inside
    // http-proxy-middleware — its latest release, nothing to upgrade to.
    service({
      name: 'gateway',
      dir: 'api-gateway',
      prefix: 'GATEWAY',
      // The only public port. Azure sets PORT (usually 8080); locally 3000.
      port: process.env.PORT || 3000,
      nodeArgs: '--disable-warning=DEP0060',
    }),
    service({ name: 'auth', dir: 'auth-service', prefix: 'AUTH', port: 4001 }),
    service({ name: 'user', dir: 'user-service', prefix: 'USER', port: 4002 }),
    service({ name: 'hotspot', dir: 'hotspot-service', prefix: 'HOTSPOT', port: 4003 }),
    service({ name: 'feed', dir: 'feed-service', prefix: 'FEED', port: 4004 }),
    service({ name: 'notify', dir: 'notification-service', prefix: 'NOTIFY', port: 4005 }),
    service({ name: 'chat', dir: 'chat-service', prefix: 'CHAT', port: 4006, extraEnv: mediaBinaries() }),
  ],
};
