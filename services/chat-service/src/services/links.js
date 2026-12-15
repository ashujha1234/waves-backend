import dns from 'node:dns/promises';
import net from 'node:net';

import { env } from '../config/env.js';
import { Message } from '../models/message.model.js';
import { logger } from '../utils/logger.js';

/**
 * Slice 6b: links in messages, for Shared Media → Links.
 *
 * URLs are found when a message is sent and stored on it; each page's
 * <title> is fetched afterwards, never holding up the send. The fetch reaches
 * the public internet on a user's say-so, so it is fenced in: http(s) only,
 * no private / loopback / link-local addresses (checked again on every
 * redirect), 3 redirects, a short timeout and the first 256 KB of the page.
 */

const URL_PATTERN = /\bhttps?:\/\/[^\s<>"'`]+/gi;
// Also "www.example.com/…" without a scheme, the way people type them.
const WWW_PATTERN = /(^|\s)(www\.[^\s<>"'`]+\.[^\s<>"'`]+)/gi;
const MAX_LINKS = 5;
const MAX_BYTES = 256 * 1024;

const trimEnd = (url) => url.replace(/[).,;:!?\]}]+$/, '');

/** `[{ url, domain, title: null }]` for up to 5 distinct URLs in a text. */
export const extractLinks = (text) => {
  if (!text) return [];
  const found = [];
  for (const m of text.matchAll(URL_PATTERN)) found.push(trimEnd(m[0]));
  for (const m of text.matchAll(WWW_PATTERN)) found.push(`https://${trimEnd(m[2])}`);
  const links = [];
  for (const raw of found) {
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      continue;
    }
    if (links.some((l) => l.url === parsed.href)) continue;
    links.push({ url: parsed.href, domain: parsed.hostname.replace(/^www\./, ''), title: null });
    if (links.length === MAX_LINKS) break;
  }
  return links;
};

const isPrivate = (ip) => {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v6 = ip.toLowerCase();
  if (v6.startsWith('::ffff:')) return isPrivate(v6.slice(7));
  return v6 === '::1' || v6 === '::' || v6.startsWith('fc') || v6.startsWith('fd') || v6.startsWith('fe80');
};

const safeHost = async (hostname) => {
  if (net.isIP(hostname)) return !isPrivate(hostname);
  if (/^localhost$/i.test(hostname) || hostname.endsWith('.local') || hostname.endsWith('.internal')) return false;
  try {
    const addresses = await dns.lookup(hostname, { all: true });
    return addresses.length > 0 && addresses.every((a) => !isPrivate(a.address));
  } catch {
    return false;
  }
};

const decode = (s) =>
  s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/\s+/g, ' ')
    .trim();

const titleIn = (html) => {
  const og = html.match(/<meta[^>]+property=["']og:title["'][^>]*content=["']([^"']+)["']/i) ?? html.match(/<meta[^>]+content=["']([^"']+)["'][^>]*property=["']og:title["']/i);
  const tag = html.match(/<title[^>]*>([^<]*)<\/title>/i);
  const raw = og?.[1] ?? tag?.[1];
  return raw ? decode(raw).slice(0, 200) || null : null;
};

/** The page's title, or null. Never throws. */
export const fetchTitle = async (url) => {
  let current = url;
  try {
    for (let hop = 0; hop <= 3; hop++) {
      const parsed = new URL(current);
      if (!['http:', 'https:'].includes(parsed.protocol) || !(await safeHost(parsed.hostname))) return null;
      const response = await fetch(current, {
        redirect: 'manual',
        headers: { 'user-agent': 'WavesChatLinkPreview/1.0', accept: 'text/html' },
        signal: AbortSignal.timeout(env.links.timeoutMs),
      });
      if (response.status >= 300 && response.status < 400 && response.headers.get('location')) {
        current = new URL(response.headers.get('location'), current).href;
        continue;
      }
      if (!response.ok || !String(response.headers.get('content-type')).includes('text/html')) return null;
      const reader = response.body.getReader();
      let html = '';
      let bytes = 0;
      const decoder = new TextDecoder();
      while (bytes < MAX_BYTES) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.length;
        html += decoder.decode(value, { stream: true });
        if (/<\/title>/i.test(html)) break;
      }
      reader.cancel().catch(() => {});
      return titleIn(html);
    }
  } catch (error) {
    logger.warn(`Link title for ${url} failed:`, error.message);
  }
  return null;
};

/** After a send: fill in the titles of a message's links. Fire and forget. */
export const fillTitles = (messageId, links) => {
  if (!env.links.fetchTitles || !links?.length) return;
  (async () => {
    const titles = await Promise.all(links.map((l) => fetchTitle(l.url)));
    if (!titles.some(Boolean)) return;
    await Message.updateOne({ _id: messageId }, { $set: { links: links.map((l, i) => ({ ...l, title: titles[i] })) } });
  })().catch((error) => logger.warn('Link titles failed:', error.message));
};
