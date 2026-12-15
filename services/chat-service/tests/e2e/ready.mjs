/**
 * A script that imports chat-service's files (env.js) makes node --watch on
 * Windows restart chat-service a couple of seconds later. Call this after
 * that import, before the first request, so the first calls do not 502.
 */
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export const waitForChat = async () => {
  await wait(3000);
  for (let i = 0; i < 20; i++) {
    try {
      const health = await (await fetch('http://localhost:4006/api/v1/health')).json();
      if (health.uptime > 2) return;
    } catch {
      /* restarting */
    }
    await wait(1000);
  }
};
