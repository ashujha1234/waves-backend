import { Readable } from 'node:stream';

import { env } from '../config/env.js';
import { asyncHandler } from '../utils/asyncHandler.js';

/**
 * GET /p/:code — the page a copied post link opens in a browser (design H13).
 *
 * The app's "Copy link" / "Share" hand out `SHARE_BASE_URL/<code>`, and until
 * now nothing served that path, so every shared link was a 404. This page asks
 * feed-service for the post the same way a signed-out viewer would
 * (`GET /posts/by-code/:code`, no token): only a public post by a public account
 * comes back, everything else answers 404 and the page says "not available"
 * without confirming the post exists.
 *
 * "Open in Chum" is a `chum://post/<code>` deep link; the store links come from
 * APP_STORE_URL / PLAY_STORE_URL and are left out when unset. Open Graph tags
 * make the link preview in WhatsApp / iMessage show the text and image.
 *
 * Slice 10 adds the other three links the apps hand out — /h/:handle (hotspot),
 * /u/:username (profile), /g/:code (group invite) — on the same page. Their
 * services have no anonymous route, so each is read over that service's
 * /internal preview route (INTERNAL_API_KEY), which answers only for something
 * public: a public published hotspot, a public active profile, an active invite
 * code. Anything else is the same "isn't available" 404 as a post.
 *
 * BE-4 (3 Dec 2026) adds /c/:slug — a shared Card Studio card, read over
 * user-service's /internal/cards/preview. A browser is a stranger: public rows
 * only, and a "connect on Chum to see …" line for what connections would get.
 */

const CODE = /^[A-Za-z0-9]{6,24}$/;

const escapeHtml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const fetchPost = async (code) => {
  try {
    const response = await fetch(`${env.services.feed}${env.apiPrefix}/posts/by-code/${code}`, {
      signal: AbortSignal.timeout(env.proxyTimeoutMs),
    });
    if (!response.ok) return null;
    const body = await response.json();
    return body?.data ?? null;
  } catch {
    return null;
  }
};

/** An /internal preview read: the `data`, or null for any failure (404, key unset, service down). */
const fetchInternal = async (url) => {
  if (!env.internalApiKey) return null;
  try {
    const response = await fetch(url, {
      headers: { 'x-internal-key': env.internalApiKey },
      signal: AbortSignal.timeout(env.proxyTimeoutMs),
    });
    if (!response.ok) return null;
    const body = await response.json();
    return body?.data ?? null;
  } catch {
    return null;
  }
};

const timeAgo = (iso) => {
  const minutes = Math.max(1, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
};

const page = ({ title, description, image, inner, css = '' }) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(description)}">
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(description)}">
<meta name="twitter:card" content="${image ? 'summary_large_image' : 'summary'}">
<meta name="twitter:title" content="${escapeHtml(title)}">
<meta name="twitter:description" content="${escapeHtml(description)}">
${image ? `<meta property="og:image" content="${escapeHtml(image)}">
<meta name="twitter:image" content="${escapeHtml(image)}">` : ''}
<meta name="robots" content="noindex">
<style>
:root{--bg:#F6F4FD;--card:#FFFFFF;--ink:#111111;--muted:#6B6B6B;--accent:#9286E0;--line:#ECE9F7}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font-family:Outfit,system-ui,-apple-system,"Segoe UI",sans-serif}
header{background:var(--card);border-bottom:1px solid var(--line);padding:14px 16px;display:flex;align-items:center;gap:8px}
.logo{width:28px;height:28px;border-radius:8px;background:var(--accent);color:#fff;font-weight:700;display:grid;place-items:center}
main{max-width:480px;margin:0 auto;padding:16px;display:grid;gap:14px}
.card{background:var(--card);border-radius:18px;padding:14px;display:grid;gap:10px}
.who{display:flex;align-items:center;gap:10px}
.avatar{width:40px;height:40px;border-radius:20px;background:#E4DFFA;color:#6E60C9;font-weight:600;display:grid;place-items:center;overflow:hidden}
.avatar img{width:100%;height:100%;object-fit:cover}
.muted{color:var(--muted);font-size:13px}
.media{width:100%;border-radius:14px;max-height:420px;object-fit:cover;background:#E4DFFA}
.cta{display:block;text-align:center;height:52px;line-height:52px;border-radius:26px;background:var(--accent);color:#fff;font-weight:600;text-decoration:none}
.stores{display:flex;gap:12px;justify-content:center;font-size:14px}
.stores a{color:#6E60C9;font-weight:600;text-decoration:none}
p{margin:0;white-space:pre-line}
${css}
</style>
</head>
<body>
<header><span class="logo">c</span><strong>chum</strong></header>
<main>${inner}</main>
</body>
</html>`;

const storeLinks = () => {
  const links = [
    process.env.APP_STORE_URL ? `<a href="${escapeHtml(process.env.APP_STORE_URL)}">App Store</a>` : '',
    process.env.PLAY_STORE_URL ? `<a href="${escapeHtml(process.env.PLAY_STORE_URL)}">Google Play</a>` : '',
  ].filter(Boolean);
  return links.length ? `<div class="stores">${links.join('')}</div>` : '';
};

export const sharedPostPage = asyncHandler(async (req, res) => {
  const code = String(req.params.code ?? '');
  const post = CODE.test(code) ? await fetchPost(code) : null;
  const deepLink = `chum://post/${encodeURIComponent(code)}`;

  res.set('Cache-Control', 'public, max-age=60');

  if (!post) {
    res.status(404).type('html').send(
      page({
        title: 'Post not available · Chum',
        description: 'This post may be private or deleted.',
        inner: `<div class="card"><strong>This post isn't available</strong><span class="muted">It may be private or deleted. Open Chum to see if you have access.</span></div>
<a class="cta" href="${deepLink}">Open in Chum</a>${storeLinks()}`,
      })
    );
    return;
  }

  const name = post.author?.displayName || post.author?.username || 'Chum user';
  const handle = post.author?.username ? `@${post.author.username} · ` : '';
  const first = post.media?.[0];
  const image = first ? first.posterUrl || (first.type === 'image' ? first.url : null) : null;
  const avatar = post.author?.avatarUrl
    ? `<img src="${escapeHtml(post.author.avatarUrl)}" alt="">`
    : escapeHtml(name.split(' ').map((part) => part[0]).join('').slice(0, 2).toUpperCase());
  const mediaHtml = !first
    ? ''
    : first.type === 'video'
      ? `<video class="media" src="${escapeHtml(first.url)}" poster="${escapeHtml(first.posterUrl ?? '')}" controls playsinline preload="metadata"></video>`
      : `<img class="media" src="${escapeHtml(first.url)}" alt="">`;
  const description = (post.body || `${name} shared a post on Chum`).slice(0, 160);

  res.status(200).type('html').send(
    page({
      title: `${name} on Chum`,
      description,
      image,
      inner: `<div class="card">
<div class="who"><span class="avatar">${avatar}</span><div><strong>${escapeHtml(name)}</strong><div class="muted">${escapeHtml(handle)}${escapeHtml(timeAgo(post.createdAt))}</div></div></div>
${post.body ? `<p>${escapeHtml(post.body)}</p>` : ''}
${mediaHtml}
<span class="muted">${Number(post.counts?.likes ?? 0)} likes · ${Number(post.counts?.comments ?? 0)} comments</span>
</div>
<a class="cta" href="${deepLink}">Open in Chum</a>
<span class="muted" style="text-align:center">Get Chum to like, comment and join hotspots.</span>
${storeLinks()}`,
    })
  );
});

/** The "isn't available" page every link shares: 404, no hint whether the thing exists. */
const sendUnavailable = (res, { what, reason, deepLink }) =>
  res.status(404).type('html').send(
    page({
      title: `${what[0].toUpperCase()}${what.slice(1)} not available · Chum`,
      description: `This ${what} may be ${reason}.`,
      inner: `<div class="card"><strong>This ${what} isn't available</strong><span class="muted">It may be ${reason}. Open Chum to see if you have access.</span></div>
<a class="cta" href="${deepLink}">Open in Chum</a>${storeLinks()}`,
    })
  );

const initials = (name) => escapeHtml(name.split(' ').map((part) => part[0]).join('').slice(0, 2).toUpperCase());

// Hotspot times are local events; the page has no viewer time zone to go on.
const whenText = (iso) =>
  iso
    ? new Date(iso).toLocaleString('en-IN', {
        timeZone: 'Asia/Kolkata',
        weekday: 'short',
        day: 'numeric',
        month: 'short',
        hour: 'numeric',
        minute: '2-digit',
      })
    : '';

const HANDLE = /^[a-z0-9-]{1,120}$/i;
const USERNAME = /^[a-z0-9._]{1,40}$/i;
const INVITE_CODE = /^[A-Za-z0-9]{6,20}$/;

/** GET /h/:handle — a shared hotspot (id or slug). */
export const sharedHotspotPage = asyncHandler(async (req, res) => {
  const handle = String(req.params.handle ?? '');
  const hotspot = HANDLE.test(handle)
    ? await fetchInternal(`${env.services.hotspot}${env.apiPrefix}/internal/hotspots/preview/${encodeURIComponent(handle)}`)
    : null;
  const deepLink = `chum://hotspot/${encodeURIComponent(handle)}`;

  res.set('Cache-Control', 'public, max-age=60');
  if (!hotspot) return sendUnavailable(res, { what: 'hotspot', reason: 'private, cancelled or over', deepLink });

  const when = whenText(hotspot.startsAt);
  const where = [hotspot.place, hotspot.city].filter(Boolean).join(', ');
  const description = [when, where].filter(Boolean).join(' · ') || 'A hotspot on Chum';

  res.status(200).type('html').send(
    page({
      title: `${hotspot.name} · Chum`,
      description,
      image: hotspot.coverUrl,
      inner: `<div class="card">
${hotspot.coverUrl ? `<img class="media" src="${escapeHtml(hotspot.coverUrl)}" alt="">` : ''}
<strong>${escapeHtml(hotspot.name)}</strong>
${hotspot.heading ? `<p>${escapeHtml(hotspot.heading)}</p>` : ''}
${when ? `<span class="muted">${escapeHtml(when)}</span>` : ''}
${where ? `<span class="muted">${escapeHtml(where)}</span>` : ''}
</div>
<a class="cta" href="${deepLink}">Open in Chum</a>
<span class="muted" style="text-align:center">Get Chum to join this hotspot.</span>
${storeLinks()}`,
    })
  );
});

/** GET /u/:username — a shared profile. */
export const sharedProfilePage = asyncHandler(async (req, res) => {
  const username = String(req.params.username ?? '');
  const profile = USERNAME.test(username)
    ? await fetchInternal(`${env.services.user}${env.apiPrefix}/internal/profiles/preview/${encodeURIComponent(username)}`)
    : null;
  const deepLink = `chum://user/${encodeURIComponent(username)}`;

  res.set('Cache-Control', 'public, max-age=60');
  if (!profile) return sendUnavailable(res, { what: 'profile', reason: 'private or deleted', deepLink });

  const name = profile.displayName || profile.username || 'Chum user';
  const avatar = profile.avatarUrl ? `<img src="${escapeHtml(profile.avatarUrl)}" alt="">` : initials(name);

  res.status(200).type('html').send(
    page({
      title: `${name} on Chum`,
      description: (profile.bio || `@${profile.username} is on Chum`).slice(0, 160),
      image: profile.avatarUrl,
      inner: `<div class="card">
<div class="who"><span class="avatar">${avatar}</span><div><strong>${escapeHtml(name)}</strong><div class="muted">@${escapeHtml(profile.username)}</div></div></div>
${profile.bio ? `<p>${escapeHtml(profile.bio)}</p>` : ''}
</div>
<a class="cta" href="${deepLink}">Open in Chum</a>
<span class="muted" style="text-align:center">Get Chum to connect and message.</span>
${storeLinks()}`,
    })
  );
});

/** GET /g/:code — a group invite link. */
export const sharedGroupInvitePage = asyncHandler(async (req, res) => {
  const code = String(req.params.code ?? '');
  const group = INVITE_CODE.test(code)
    ? await fetchInternal(`${env.services.chat}${env.apiPrefix}/internal/groups/join/${encodeURIComponent(code)}/preview`)
    : null;
  const deepLink = `chum://g/${encodeURIComponent(code)}`;

  res.set('Cache-Control', 'public, max-age=60');
  if (!group) return sendUnavailable(res, { what: 'invite link', reason: 'revoked or replaced', deepLink });

  const name = group.title || 'Chum group';
  const avatar = group.avatarUrl ? `<img src="${escapeHtml(group.avatarUrl)}" alt="">` : initials(name);
  const members = `${Number(group.memberCount ?? 0)} member${Number(group.memberCount) === 1 ? '' : 's'}`;

  res.status(200).type('html').send(
    page({
      title: `Join ${name} on Chum`,
      description: `You're invited to join ${name} · ${members}`,
      image: group.avatarUrl,
      inner: `<div class="card">
<div class="who"><span class="avatar">${avatar}</span><div><strong>${escapeHtml(name)}</strong><div class="muted">${escapeHtml(members)}${group.groupType === 'open' ? '' : ' · Admins approve new members'}</div></div></div>
<span class="muted">You're invited to join this group chat.</span>
</div>
<a class="cta" href="${deepLink}">Open in Chum</a>
${storeLinks()}`,
    })
  );
});

const ACCOUNT_ID = /^[a-f0-9]{24}$/i;

/**
 * GET /invite/:code — the "Invite Friends" link (GET /users/me/invite hands out
 * `<PUBLIC_BASE_URL>/invite/<username or account id>`); until now nothing
 * served it. Shows the inviter when the code is a username with a public
 * profile, and a plain "You're invited to Chum" page otherwise — never a 404,
 * because an invite to the app itself is always valid.
 */
export const sharedInvitePage = asyncHandler(async (req, res) => {
  const code = String(req.params.code ?? '');
  const valid = USERNAME.test(code) || ACCOUNT_ID.test(code);
  const profile =
    valid && !ACCOUNT_ID.test(code)
      ? await fetchInternal(`${env.services.user}${env.apiPrefix}/internal/profiles/preview/${encodeURIComponent(code)}`)
      : null;
  const deepLink = valid ? `chum://invite/${encodeURIComponent(code)}` : 'chum://';

  res.set('Cache-Control', 'public, max-age=60');

  const name = profile ? profile.displayName || profile.username || 'A friend' : null;
  const avatar = profile ? (profile.avatarUrl ? `<img src="${escapeHtml(profile.avatarUrl)}" alt="">` : initials(name)) : '';
  const who = profile
    ? `<div class="who"><span class="avatar">${avatar}</span><div><strong>${escapeHtml(name)}</strong><div class="muted">@${escapeHtml(profile.username)}</div></div></div>`
    : '';

  res.status(200).type('html').send(
    page({
      title: profile ? `${name} invited you to Chum` : "You're invited to Chum",
      description: 'Meet people, join hotspots and chat on Chum.',
      image: profile?.avatarUrl,
      inner: `<div class="card">
${who}
<strong>${profile ? `${escapeHtml(name)} invited you to Chum` : "You're invited to Chum"}</strong>
<span class="muted">Meet people, join hotspots and chat on Chum.</span>
</div>
<a class="cta" href="${deepLink}">Open in Chum</a>
${storeLinks()}`,
    })
  );
});

// Card Studio colour tokens (gc_model.dart gcColours) — the band at the top of the card.
const CARD_COLOURS = {
  pitch: '#4E9E82',
  indigo: '#5A63C7',
  forest: '#2E7D63',
  ember: '#D97548',
  brick: '#C75A5A',
  rose: '#DB6E9C',
  lilac: '#9286E0',
  sand: '#C99248',
};
const SLUG = /^[A-Za-z0-9_-]{6,32}$/;
const GATED_NAMES = {
  phone: 'phone number',
  email: 'email',
  linkedin: 'LinkedIn',
  instagram: 'Instagram',
  x: 'X',
  github: 'GitHub',
  youtube: 'YouTube',
  snapchat: 'Snapchat',
  website: 'website',
  address: 'address',
};
const PROFILE_URLS = {
  instagram: 'https://instagram.com/',
  x: 'https://x.com/',
  github: 'https://github.com/',
  youtube: 'https://youtube.com/@',
  snapchat: 'https://snapchat.com/add/',
  linkedin: 'https://www.linkedin.com/in/',
};

/**
 * Where a row's value should link, or null for plain text. Only ever an
 * http(s) URL the owner typed, or one built from a bare handle / domain — never
 * whatever scheme a value happens to start with.
 */
const rowHref = (kind, value) => {
  const text = String(value ?? '').trim();
  if (/^https?:\/\/\S+$/i.test(text)) return text;
  const handle = text.replace(/^@/, '');
  if (PROFILE_URLS[kind] && /^[A-Za-z0-9._-]{1,60}$/.test(handle)) return PROFILE_URLS[kind] + handle;
  if ((kind === 'website' || kind === 'link') && /^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(text)) return `https://${text}`;
  return null;
};

const listNames = (names) =>
  names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;

const CARD_CSS = (band) => `.idcard{padding:0;overflow:hidden}.band{height:64px;background:${band}}
.idbody{padding:0 16px 16px;display:grid;gap:8px;margin-top:-32px}
.idphoto{width:64px;height:64px;border-radius:32px;border:3px solid #fff;background:#E4DFFA;color:#6E60C9;font-weight:600;font-size:20px;display:grid;place-items:center;overflow:hidden}
.idphoto img{width:100%;height:100%;object-fit:cover}
.badge{justify-self:start;font-size:12px;font-weight:600;color:#196B51;background:#E4F2EC;border-radius:12px;padding:3px 10px}
.tags{display:flex;flex-wrap:wrap;gap:6px}.tags span{font-size:12px;background:#F2F0F7;border-radius:12px;padding:3px 10px}
.rows{list-style:none;margin:0;padding:0;display:grid;gap:10px}.rows li{display:grid;gap:2px;overflow-wrap:anywhere}
.rows a{color:#6E60C9;font-weight:500;text-decoration:none}
.gallery{display:flex;gap:8px;overflow-x:auto;scroll-snap-type:x mandatory;padding-bottom:2px}
.gallery img{flex:none;width:120px;height:120px;border-radius:12px;object-fit:cover;scroll-snap-align:start;background:#F2F0F7}
.gated{font-size:13px;color:var(--muted);background:#F6F4FD;border-radius:12px;padding:10px 12px}`;

/** GET /c/:slug — a shared Card Studio card (BE-4). */
export const sharedCardPage = asyncHandler(async (req, res) => {
  const slug = String(req.params.slug ?? '');
  const card = SLUG.test(slug)
    ? await fetchInternal(`${env.services.user}${env.apiPrefix}/internal/cards/preview/${encodeURIComponent(slug)}`)
    : null;
  const deepLink = `chum://card/${encodeURIComponent(slug)}`;

  res.set('Cache-Control', 'public, max-age=60');
  if (!card) return sendUnavailable(res, { what: 'card', reason: 'switched off or removed', deepLink });

  const name = card.name || card.owner?.displayName || card.owner?.username || 'Chum user';
  const photo = card.photoUrl || card.owner?.avatarUrl || null;
  const where = card.kind === 'general' ? card.general?.activity : card.work?.company;
  const subtitle = [card.role, where].filter(Boolean).join(' · ');
  const band = CARD_COLOURS[card.theme?.colour] || CARD_COLOURS.lilac;
  const badge =
    card.badge?.verifiedAt && (!card.badge.expiresAt || new Date(card.badge.expiresAt) > new Date())
      ? `<span class="badge">✓ Verified work email${card.badge.domain ? ` · ${escapeHtml(card.badge.domain)}` : ''}</span>`
      : '';
  const business = card.businessCheck?.verified ? '<span class="badge">✓ Verified business</span>' : '';
  const tags = [card.general?.team, ...(card.general?.tags ?? [])].filter(Boolean);
  const rows = (card.fields ?? [])
    .map((field) => {
      const href = rowHref(field.kind, field.value);
      const value = escapeHtml(field.value);
      const shown = href
        ? `<a href="${escapeHtml(href)}" rel="nofollow noopener ugc" target="_blank">${value}</a>`
        : `<span>${value}</span>`;
      return `<li><span class="muted">${escapeHtml(field.label || field.kind)}</span>${shown}</li>`;
    })
    .join('');
  // Business gallery (up to 6); only http(s) URLs from our own storage.
  const photos = (card.photos ?? []).filter((url) => ['http://', 'https://'].some((p) => String(url).startsWith(p))).slice(0, 6);
  const gallery = photos.length
    ? `<div class="gallery">${photos.map((url) => `<img src="${escapeHtml(url)}" alt="" loading="lazy">`).join('')}</div>`
    : '';
  const gated = (card.gated ?? []).map((kind) => GATED_NAMES[kind] || kind);
  const description = [subtitle, card.city].filter(Boolean).join(' · ') || card.headline || `${name}'s card on Chum`;

  res.status(200).type('html').send(
    page({
      title: `${name} · ${card.title} · Chum`,
      description: description.slice(0, 160),
      image: photo,
      css: CARD_CSS(band),
      inner: `<div class="card idcard">
<div class="band"></div>
<div class="idbody">
<span class="idphoto">${photo ? `<img src="${escapeHtml(photo)}" alt="">` : initials(name)}</span>
<div><strong>${escapeHtml(name)}</strong>${subtitle ? `<div class="muted">${escapeHtml(subtitle)}</div>` : ''}</div>
${badge}${business}
${card.headline ? `<p>${escapeHtml(card.headline)}</p>` : ''}
${card.city ? `<span class="muted">${escapeHtml(card.city)}</span>` : ''}
${card.bio ? `<p>${escapeHtml(card.bio)}</p>` : ''}
${tags.length ? `<div class="tags">${tags.map((tag) => `<span>${escapeHtml(tag)}</span>`).join('')}</div>` : ''}
${gallery}
${rows ? `<ul class="rows">${rows}</ul>` : ''}
${gated.length ? `<div class="gated">Connect with ${escapeHtml(name)} on Chum to see their ${escapeHtml(listNames(gated))}.</div>` : ''}
</div>
</div>
<a class="cta" href="${deepLink}">Open in Chum</a>
<span class="muted" style="text-align:center">Get Chum to save this card and connect.</span>
${storeLinks()}`,
    })
  );
});

// --- QR file share: /f/:code ---------------------------------------------------

const FILE_CODE = /^[A-Za-z0-9]{8,16}$/;

/** The /internal file preview: { status, data } — 200 live, 410 over (details), 404 / null otherwise. */
const fetchFile = async (code) => {
  if (!env.internalApiKey) return null;
  try {
    const response = await fetch(
      `${env.services.user}${env.apiPrefix}/internal/files/preview/${encodeURIComponent(code)}`,
      { headers: { 'x-internal-key': env.internalApiKey }, signal: AbortSignal.timeout(env.proxyTimeoutMs) }
    );
    if (response.status !== 200 && response.status !== 410) return null;
    const body = await response.json();
    return { status: response.status, data: response.status === 200 ? body?.data : body?.details ?? {}, code: body?.code };
  } catch {
    return null;
  }
};

const sizeText = (bytes) => {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
};

const expiryText = (iso) => {
  if (!iso) return 'No expiry';
  const minutes = Math.round((new Date(iso).getTime() - Date.now()) / 60000);
  if (minutes < 60) return `Expires in ${Math.max(1, minutes)} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `Expires in ${hours} h`;
  return `Expires in ${Math.round(hours / 24)} days`;
};

const FILE_CSS = `.file{display:flex;align-items:center;gap:12px}
.ficon{flex:none;width:48px;height:48px;border-radius:12px;background:#E4DFFA;color:#6E60C9;font-weight:700;font-size:12px;display:grid;place-items:center;text-transform:uppercase}
.fname{font-weight:600;overflow-wrap:anywhere}
.preview{width:100%;border-radius:14px;max-height:420px;object-fit:contain;background:#F2F0F7}
.link{overflow-wrap:anywhere;color:#6E60C9;font-weight:500}
.ghost{display:block;text-align:center;height:48px;line-height:48px;border-radius:24px;border:1px solid var(--accent);color:#6E60C9;font-weight:600;text-decoration:none}`;

/** GET /f/:code — a shared document, photo or link from the QR module. */
export const sharedFilePage = asyncHandler(async (req, res) => {
  const code = String(req.params.code ?? '');
  const found = FILE_CODE.test(code) ? await fetchFile(code) : null;
  const deepLink = `chum://file/${encodeURIComponent(code)}`;

  res.set('Cache-Control', 'no-store');
  if (!found) return sendUnavailable(res, { what: 'file', reason: 'removed, or the QR was replaced', deepLink });

  if (found.status === 410) {
    const stopped = found.code === 'FILE_STOPPED';
    const name = found.data?.name ? `<span class="muted">${escapeHtml(found.data.name)}</span>` : '';
    return res.status(410).type('html').send(
      page({
        title: `${stopped ? 'Sharing stopped' : 'QR expired'} · Chum`,
        description: stopped ? 'The owner stopped sharing this.' : 'This QR has expired.',
        inner: `<div class="card"><strong>${stopped ? 'The owner stopped sharing this' : 'This QR has expired'}</strong>${name}<span class="muted">Ask them to share it again.</span></div>
<a class="cta" href="${deepLink}">Open in Chum</a>${storeLinks()}`,
      })
    );
  }

  const file = found.data;
  const by = file.owner?.displayName || file.owner?.username || 'A Chum user';
  const ext = (String(file.name).match(/\.([A-Za-z0-9]{1,5})$/)?.[1] || (file.type === 'photo' ? 'img' : 'file')).slice(0, 4);
  const download = `/f/${encodeURIComponent(code)}/download`;
  const isLink = file.type === 'link' && /^https?:\/\//i.test(String(file.link ?? ''));

  const body = isLink
    ? `<div class="card"><span class="muted">${escapeHtml(by)} shared a link</span>
<a class="link" href="${escapeHtml(file.link)}" rel="nofollow noopener ugc">${escapeHtml(file.link)}</a>
<span class="muted">${escapeHtml(expiryText(file.expiresAt))}</span></div>
<a class="cta" href="${escapeHtml(file.link)}" rel="nofollow noopener ugc">Open link</a>`
    : `<div class="card"><span class="muted">${escapeHtml(by)} shared a ${file.type === 'photo' ? 'photo' : 'document'}</span>
${file.type === 'photo' && file.mime !== 'image/heic' && file.mime !== 'image/heif' ? `<img class="preview" src="${download}" alt="">` : ''}
<div class="file"><span class="ficon">${escapeHtml(ext)}</span><div><div class="fname">${escapeHtml(file.name)}</div><div class="muted">${escapeHtml(sizeText(file.size))} · ${escapeHtml(expiryText(file.expiresAt))}</div></div></div></div>
<a class="cta" href="${download}">${file.type === 'photo' ? 'Open photo' : 'Download'}</a>`;

  res.status(200).type('html').send(
    page({
      title: `${file.name} · shared on Chum`,
      description: `${by} shared ${isLink ? 'a link' : `"${file.name}"`} with you on Chum.`.slice(0, 160),
      css: FILE_CSS,
      inner: `${body}
<a class="ghost" href="${deepLink}">Open in Chum</a>
${storeLinks()}`,
    })
  );
});

/** GET /f/:code/download — streams the bytes; anything but a live file goes back to the page. */
export const sharedFileDownload = asyncHandler(async (req, res) => {
  const code = String(req.params.code ?? '');
  if (!FILE_CODE.test(code) || !env.internalApiKey) return res.redirect(302, `/f/${encodeURIComponent(code)}`);
  let response;
  try {
    response = await fetch(`${env.services.user}${env.apiPrefix}/internal/files/content/${encodeURIComponent(code)}`, {
      headers: { 'x-internal-key': env.internalApiKey },
      signal: AbortSignal.timeout(120_000),
    });
  } catch {
    response = null;
  }
  if (!response || response.status !== 200 || !response.body) {
    return res.redirect(302, `/f/${encodeURIComponent(code)}`);
  }
  for (const header of ['content-type', 'content-length', 'content-disposition', 'content-security-policy']) {
    const value = response.headers.get(header);
    if (value) res.set(header, value);
  }
  res.set({ 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store' });
  res.status(200);
  Readable.fromWeb(response.body).pipe(res);
});
