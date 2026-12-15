const SERVICE = 'notification-service';
const stamp = () => new Date().toISOString();

export const logger = {
  info: (...args) => console.log(`[${stamp()}] [${SERVICE}] INFO `, ...args),
  warn: (...args) => console.warn(`[${stamp()}] [${SERVICE}] WARN `, ...args),
  error: (...args) => console.error(`[${stamp()}] [${SERVICE}] ERROR`, ...args),
};
