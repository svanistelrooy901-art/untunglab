import { generateCode, normaliseCode } from '../../src/license/code';
import { signLicense, type LicensePayload } from '../../src/license/token';
import { md5 } from './md5';
import { ADMIN_CSP, renderAdminPage } from './adminPage';
import { BUY_CSP, RETURN_CSP, renderBuyPage, renderReturnPage } from './pages';
import type { Mailer, Order, Store, ToyyibClient } from './ports';
import type { TrafficSource } from './traffic';

export interface Config {
  /** Normal price in sen. */
  priceSen: number;
  /** Early-bird price in sen for the first `earlyBirdSlots` paid orders (D-80). Optional; 0 slots = no early bird. */
  earlyBirdPriceSen?: number;
  earlyBirdSlots?: number;
  toyyibSecret: string;
  adminToken: string;
  privateKeyJwk: JsonWebKey;
  /** The app's origin, allowed to call the API from a browser. */
  appOrigin: string;
  /** Full address of the app (with path), used for the images and links on the sales page. Optional. */
  appUrl?: string;
  /** Sandbox only: include the payment provider's error text in a failed-order reply so setup problems are visible. */
  debugErrors?: boolean;
  /** Public base URL of this server, used for ToyyibPay's callback and return URLs. */
  publicBaseUrl: string;
  maxDevices: number;
  failureLimit: number;
  failureWindowMinutes: number;
  /** Public site token of the Cloudflare Web Analytics beacon for the sales page (D-93). Empty = no beacon. */
  cfBeaconToken?: string;
  /**
   * Where UntungLab is sold now (D-99): the smeLab sales page. When set, `/` and `/beli` count the visit and send the
   * person there; orders, payments, licences and the admin page stay here.
   */
  salesUrl?: string;
}

export interface Deps {
  store: Store;
  toyyib: ToyyibClient;
  mailer: Mailer;
  now: () => Date;
  randomBytes: (n: number) => Uint8Array;
  config: Config;
  /** Visitor numbers for /admin (D-93). Absent = not connected yet. */
  traffic?: TrafficSource;
}

const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** safeEqual is only constant-time for equal-length inputs; hash both sides first so a mismatched length never shortcuts the comparison. */
async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return hex(new Uint8Array(buf));
}

/** New orders allowed per address per window. Genuine buyers need one or two. */
const ORDER_LIMIT = 8;
const PING_LIMIT = 60;
/** Crawlers and link-preview fetchers are not people. */
const BOT = /bot|crawl|spider|slurp|preview|facebookexternalhit|whatsapp|telegram|curl|wget|headless|monitor/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PHONE = /^\+?[0-9][0-9\s-]{7,14}$/;

export function createHandler(deps: Deps): (req: Request) => Promise<Response> {
  const { store, toyyib, mailer, config } = deps;

  return async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const origin = req.headers.get('origin');
    const cors: Record<string, string> = {};
    if (origin && config.appOrigin.split(',').map((x) => x.trim()).includes(origin)) {
      cors['access-control-allow-origin'] = origin;
      cors['access-control-allow-methods'] = 'GET, POST, OPTIONS';
      cors['access-control-allow-headers'] = 'content-type, authorization';
      cors.vary = 'origin';
    }
    const secure = {
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'strict-origin-when-cross-origin',
      'content-security-policy': "frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
    };
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...secure, ...cors } });
    const csv = (body: string) => new Response(body, { status: 200, headers: { 'content-type': 'text/csv; charset=utf-8', 'cache-control': 'no-store', ...secure, ...cors } });
    const html = (body: string, csp?: string) => new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...secure, ...(csp ? { 'content-security-policy': csp } : {}) } });

    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    try {
      const path = url.pathname.replace(/\/+$/, '') || '/';
      // With the smeLab sales page, a plain ?src= tag travels with the visitor so smeLab can record it on the order (D-102).
      const tag = (url.searchParams.get('src') ?? '').trim().toLowerCase();
      const carried = /^[a-z0-9_-]{1,20}$/.test(tag) ? `?src=${tag}` : '';
      const salesPage = config.salesUrl ? `${config.salesUrl.replace(/\/+$/, '')}/${carried}#harga` : `${config.publicBaseUrl}/beli`;
      if (req.method === 'GET' && path === '/') return Response.redirect(salesPage, 302);
      if (req.method === 'GET' && path === '/mula') {
        await countVisit(req, 'start');
        return Response.redirect(config.appUrl || salesPage, 302);
      }
      if (req.method === 'GET' && path === '/beli') {
        await countVisit(req, 'view');
        if (config.salesUrl) return Response.redirect(salesPage, 302);
        return html(renderBuyPage(...(await currentPrice()), config.appUrl, config.cfBeaconToken), BUY_CSP);
      }
      if (req.method === 'GET' && path === '/terima') return html(renderReturnPage(config.appUrl), RETURN_CSP);

      if (req.method === 'GET' && path === '/admin') return html(renderAdminPage(), ADMIN_CSP);

      if (req.method === 'POST' && path === '/api/order') return await createOrder(req, json);
      const orderMatch = /^\/api\/order\/([0-9a-f]{32})$/.exec(path);
      if (req.method === 'GET' && orderMatch) return await orderStatus(orderMatch[1]!, json);
      if (req.method === 'POST' && path === '/api/toyyibpay/callback') return await callback(req);
      if (req.method === 'POST' && path === '/api/activate') return await activate(req, json);
      if (req.method === 'POST' && path === '/api/ping') return await ping(req, json);
      if (req.method === 'POST' && path === '/api/release') return await release(req, json);
      if (path.startsWith('/api/admin/')) return await admin(req, path, json, csv);
      return json(404, { error: 'not_found' });
    } catch (e) {
      console.error('unhandled', e);
      return json(500, { error: 'server' });
    }
  };

  // ---------- helpers ----------

  async function readJson(req: Request): Promise<Record<string, unknown>> {
    try {
      const v = (await req.json()) as unknown;
      return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }

  function str(v: unknown, max: number): string {
    return typeof v === 'string' ? v.trim().slice(0, max) : '';
  }
  function clientKey(req: Request): string {
    return req.headers.get('cf-connecting-ip') ?? req.headers.get('x-forwarded-for') ?? 'unknown';
  }

  type Json = (status: number, body: unknown) => Response;

  // ---------- buying ----------

  /** Price now and early-bird places left (null when there is no early bird or it is used up). The price is always decided here, never by the client. */
  async function currentPrice(): Promise<[number, number | null, number]> {
    const slots = config.earlyBirdSlots ?? 0;
    if (slots > 0 && config.earlyBirdPriceSen !== undefined) {
      const paid = await store.countPaidOrders();
      if (paid < slots) return [config.earlyBirdPriceSen, slots - paid, config.priceSen];
    }
    return [config.priceSen, null, config.priceSen];
  }

  async function createOrder(req: Request, json: Json): Promise<Response> {
    // Each attempt counts, so one address cannot flood ToyyibPay with bills or fill the orders table.
    const limitKey = `order:${clientKey(req)}`;
    if (await rateLimited(limitKey, ORDER_LIMIT)) return json(429, { error: 'rate_limited' });
    await store.recordFailure(limitKey, deps.now().toISOString());
    const body = await readJson(req);
    const name = str(body.name, 100);
    const email = str(body.email, 120);
    const phone = str(body.phone, 20);
    if (!name || !EMAIL.test(email) || !PHONE.test(phone)) return json(400, { error: 'invalid_input' });

    const [price] = await currentPrice();
    const orderId = hex(deps.randomBytes(16));
    let bill: { billCode: string; payUrl: string };
    try {
      bill = await toyyib.createBill({
        amountSen: price, // the price is never taken from the request
        orderId,
        name,
        email,
        phone,
        callbackUrl: `${config.publicBaseUrl}/api/toyyibpay/callback`,
        returnUrl: `${config.publicBaseUrl}/terima`,
      });
    } catch (e) {
      console.error('createBill failed', e);
      return json(502, { error: 'payment_unavailable', ...(config.debugErrors ? { detail: e instanceof Error ? e.message : String(e) } : {}) });
    }
    if (!bill.billCode) return json(502, { error: 'payment_unavailable' });

    const order: Order = {
      id: orderId, name, email, phone, amountSen: price, status: 'pending', billCode: bill.billCode,
      licenseCode: null, emailSentAt: null, createdAt: deps.now().toISOString(), paidAt: null,
    };
    await store.createOrder(order);
    const src = typeof body.src === 'string' ? body.src.trim().toLowerCase() : '';
    if (/^[a-z0-9_-]{1,20}$/.test(src)) await store.setMeta(orderId, { source: src });
    return json(200, { orderId, payUrl: bill.payUrl });
  }

  /**
   * Asks ToyyibPay directly whether this order's bill is paid (right status, right amount) and, only then, issues the licence.
   * Shared by the callback and by the return page's polling, so confirmation never depends on the callback alone.
   */
  async function confirmAndIssue(order: Order): Promise<boolean> {
    let transactions;
    try {
      transactions = await toyyib.getTransactions(order.billCode);
    } catch (e) {
      console.error('getTransactions failed', e);
      return false;
    }
    const confirmed = transactions.some(
      (t) => (t.orderId === '' || t.orderId === order.id) && t.status === '1' && t.amountSen === order.amountSen,
    );
    if (!confirmed) {
      console.log('payment not confirmed for order', order.id, `${transactions.length} transaction(s) on the bill`);
      return false;
    }
    let issued: { code: string; first: boolean } | null = null;
    for (let attempt = 0; attempt < 5 && !issued; attempt++) {
      try {
        issued = await store.markOrderPaid(order.id, generateCode(deps.randomBytes), deps.now().toISOString());
      } catch (e) {
        if (attempt === 4) throw e;
      }
    }
    if (issued?.first) {
      try {
        await mailer.sendCode(order.email, order.name, issued.code);
        await store.updateOrder(order.id, { emailSentAt: deps.now().toISOString() });
      } catch (e) {
        console.error('email failed; the code is on the order and can be resent', e);
      }
    }
    return true;
  }

  async function orderStatus(id: string, json: Json): Promise<Response> {
    let order = await store.getOrder(id);
    if (!order) return json(404, { error: 'not_found' });
    if (order.status !== 'paid') {
      await confirmAndIssue(order);
      order = (await store.getOrder(id)) ?? order;
    }
    return order.status === 'paid' && order.licenseCode ? json(200, { status: 'paid', code: order.licenseCode }) : json(200, { status: 'pending' });
  }

  /**
   * ToyyibPay's callback is never trusted on its own: the hash must match AND ToyyibPay must confirm the payment
   * when asked directly. Only then is a licence issued.
   */
  async function callback(req: Request): Promise<Response> {
    const f = new URLSearchParams(await req.text());
    const status = f.get('status') ?? '';
    const orderId = f.get('order_id') ?? '';
    const refno = f.get('refno') ?? '';
    const hash = f.get('hash') ?? '';
    console.log('callback received', JSON.stringify({ status, orderId, refno, hasHash: !!hash }));
    if (!status || !orderId || !refno || !hash) return new Response('bad request', { status: 400 });
    if (!safeEqual(hash.toLowerCase(), md5(config.toyyibSecret + status + orderId + refno + 'ok'))) {
      console.error('callback hash mismatch for order', orderId);
      return new Response('bad hash', { status: 400 });
    }
    if (status !== '1') return new Response('OK');

    const order = await store.getOrder(orderId);
    if (!order || order.status === 'paid') return new Response('OK');
    const ok = await confirmAndIssue(order);
    return ok ? new Response('OK') : new Response('try again', { status: 500 });
  }

  // ---------- devices ----------

  async function rateLimited(key: string, limit = config.failureLimit): Promise<boolean> {
    const since = new Date(deps.now().getTime() - config.failureWindowMinutes * 60_000).toISOString();
    return (await store.countFailures(key, since)) >= limit;
  }

  async function activate(req: Request, json: Json): Promise<Response> {
    const key = clientKey(req);
    if (await rateLimited(key)) return json(429, { error: 'rate_limited' });
    const body = await readJson(req);
    const deviceId = str(body.deviceId, 100);
    if (!deviceId) return json(400, { error: 'invalid_input' });
    const deviceLabel = str(body.deviceLabel, 60) || 'Peranti';

    const code = normaliseCode(typeof body.code === 'string' ? body.code : '');
    const license = code ? await store.getLicense(code) : null;
    if (!code || !license) {
      await store.recordFailure(key, deps.now().toISOString());
      return json(404, { error: 'invalid_code' });
    }
    if (license.status === 'revoked') return json(403, { error: 'revoked' });

    const devices = await store.listDevices(code);
    const known = devices.some((d) => d.deviceId === deviceId);
    if (!known) {
      if (devices.length >= config.maxDevices) {
        return json(409, { error: 'device_limit', devices: devices.map((d) => ({ label: d.label, activatedAt: d.activatedAt })) });
      }
      await store.addDevice(code, { deviceId, label: deviceLabel, activatedAt: deps.now().toISOString() });
    }
    const payload: LicensePayload = { v: 1, plan: 'lifetime', deviceId, codeHint: code.slice(-4), issuedAt: deps.now().toISOString() };
    return json(200, {
      token: await signLicense(payload, config.privateKeyJwk),
      codeHint: payload.codeHint,
      devices: { used: known ? devices.length : devices.length + 1, max: config.maxDevices },
    });
  }

  async function release(req: Request, json: Json): Promise<Response> {
    const key = clientKey(req);
    if (await rateLimited(key)) return json(429, { error: 'rate_limited' });
    const body = await readJson(req);
    const code = normaliseCode(typeof body.code === 'string' ? body.code : '');
    const deviceId = str(body.deviceId, 100);
    const license = code ? await store.getLicense(code) : null;
    if (!code || !license) {
      await store.recordFailure(key, deps.now().toISOString());
      return json(404, { error: 'invalid_code' });
    }
    if (!deviceId || !(await store.removeDevice(code, deviceId))) return json(404, { error: 'unknown_device' });
    return json(200, { ok: true });
  }

  // ---------- admin ----------

  async function admin(req: Request, path: string, json: Json, csv: (body: string) => Response): Promise<Response> {
    const auth = req.headers.get('authorization') ?? '';
    const adminKey = `admin:${clientKey(req)}`;
    if (await rateLimited(adminKey)) return json(429, { error: 'rate_limited' });
    if (!config.adminToken || !safeEqual(await sha256Hex(auth), await sha256Hex(`Bearer ${config.adminToken}`))) {
      await store.recordFailure(adminKey, deps.now().toISOString());
      return json(401, { error: 'unauthorized' });
    }
    if (req.method !== 'POST') return json(404, { error: 'not_found' });
    const body = await readJson(req);
    const code = normaliseCode(typeof body.code === 'string' ? body.code : '');

    switch (path) {
      case '/api/admin/revoke': {
        if (!code || !(await store.setLicenseStatus(code, 'revoked'))) return json(404, { error: 'invalid_code' });
        await audit('revoke', code);
        return json(200, { ok: true });
      }
      case '/api/admin/restore': {
        if (!code || !(await store.setLicenseStatus(code, 'active'))) return json(404, { error: 'invalid_code' });
        await audit('restore', code);
        return json(200, { ok: true });
      }
      case '/api/admin/issue': {
        // A free licence (RM0) for the owner, testers or gifts. Same order/licence rows as a purchase, so lookup, revoke and resend all work.
        const name = str(body.name, 100);
        const email = str(body.email, 120);
        if (!name || !EMAIL.test(email)) return json(400, { error: 'invalid_input' });
        const at = deps.now().toISOString();
        const order: Order = { id: hex(deps.randomBytes(16)), name, email, phone: '-', amountSen: 0, status: 'pending', billCode: 'FREE', licenseCode: null, emailSentAt: null, createdAt: at, paidAt: null };
        await store.createOrder(order);
        let issued: { code: string; first: boolean } | null = null;
        for (let attempt = 0; attempt < 5 && !issued; attempt++) {
          try {
            issued = await store.markOrderPaid(order.id, generateCode(deps.randomBytes), at);
          } catch (e) {
            if (attempt === 4) throw e;
          }
        }
        let emailed = false;
        try {
          await mailer.sendCode(email, name, issued!.code);
          await store.updateOrder(order.id, { emailSentAt: deps.now().toISOString() });
          emailed = true;
        } catch (e) {
          console.error('email failed for free licence; the code is shown to the admin', e);
        }
        await audit('issue', issued!.code);
        return json(200, { code: issued!.code, orderId: order.id, emailed });
      }
      case '/api/admin/note': {
        const order = await store.getOrder(str(body.orderId, 40));
        if (!order) return json(404, { error: 'not_found' });
        await store.setMeta(order.id, { note: str(body.note, 300) });
        await audit('note', order.id);
        return json(200, { ok: true });
      }
      case '/api/admin/log':
        return json(200, { entries: await store.listAdminLog(50) });
      case '/api/admin/insights': {
        // 30 Malaysian days ending today, zeros filled so a quiet day shows as a gap, not as a missing bar.
        const my = (offsetDays: number) => new Date(deps.now().getTime() + 8 * 3600_000 - offsetDays * 86_400_000).toISOString().slice(0, 10);
        const sinceDay = my(29);
        const got = await store.insights(sinceDay);
        const byDay = new Map(got.daily.map((d) => [d.day, d]));
        const daily = [];
        for (let k = 29; k >= 0; k--) {
          const day = my(k);
          daily.push(byDay.get(day) ?? { day, created: 0, paid: 0, revenueSen: 0 });
        }
        return json(200, { ...got, daily });
      }
      case '/api/admin/traffic': {
        // Cloudflare Web Analytics for 30 Malaysian days (D-93). A Cloudflare failure is reported, never a 500, so the rest of /admin still works.
        if (!deps.traffic) return json(200, { configured: false });
        const DAY = 86_400_000;
        const MY = 8 * 3600_000;
        const nowMs = deps.now().getTime();
        const todayStartMy = Math.floor((nowMs + MY) / DAY) * DAY; // midnight today, Malaysian clock, as if it were UTC
        const fromMs = todayStartMy - 29 * DAY - MY; // real UTC instant of midnight 29 days ago in Malaysia
        let raw;
        try {
          raw = await deps.traffic.report(new Date(fromMs).toISOString(), new Date(nowMs).toISOString());
        } catch (e) {
          console.error('traffic', e);
          return json(200, { configured: true, error: e instanceof Error ? e.message : 'Cloudflare tidak menjawab.' });
        }
        const byDay = new Map<string, { visits: number; views: number }>();
        for (const h of raw.hourly) {
          const t = Date.parse(h.hour);
          if (!Number.isFinite(t)) continue;
          const day = new Date(t + MY).toISOString().slice(0, 10);
          const cur = byDay.get(day) ?? { visits: 0, views: 0 };
          cur.visits += h.visits;
          cur.views += h.views;
          byDay.set(day, cur);
        }
        const daily = [];
        for (let k = 29; k >= 0; k--) {
          const day = new Date(todayStartMy - k * DAY).toISOString().slice(0, 10);
          daily.push({ day, ...(byDay.get(day) ?? { visits: 0, views: 0 }) });
        }
        return json(200, { configured: true, daily, pages: raw.pages, referrers: raw.referrers, devices: raw.devices, countries: raw.countries });
      }
      case '/api/admin/export': {
        await audit('export', 'csv');
        const cell = (v: string | number | null) => {
          let t = v === null ? '' : String(v);
          if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`; // a spreadsheet would run this as a formula
          return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
        };
        const lines = ['order_id,created_at,paid_at,name,email,phone,amount_rm,status,code,licence,devices,source,note'];
        for (const r of await store.exportRows()) {
          lines.push([r.orderId, r.createdAt, r.paidAt, r.name, r.email, r.phone, (r.amountSen / 100).toFixed(2), r.status, r.code, r.licenseStatus, r.devices, r.source, r.note].map(cell).join(','));
        }
        return csv(lines.join('\r\n') + '\r\n');
      }
      case '/api/admin/usage': {
        const my = (offsetDays: number) => new Date(deps.now().getTime() + 8 * 3600_000 - offsetDays * 86_400_000).toISOString().slice(0, 10);
        const got = await store.usage(my(29), deps.now().toISOString());
        const hits = new Map(got.hits.map((h) => [h.day, h]));
        const fresh = new Map(got.installs.newByDay.map((f) => [f.day, f.n]));
        const daily: { day: string; view: number; start: number; installs: number }[] = [];
        for (let k = 29; k >= 0; k--) {
          const day = my(k);
          daily.push({ day, view: hits.get(day)?.view ?? 0, start: hits.get(day)?.start ?? 0, installs: fresh.get(day) ?? 0 });
        }
        const sum = (f: (d: (typeof daily)[number]) => number) => daily.reduce((n, d) => n + f(d), 0);
        return json(200, { daily, totals: { view: sum((d) => d.view), start: sum((d) => d.start), installs30: sum((d) => d.installs) }, installs: got.installs });
      }
      case '/api/admin/stats': {
        const st = await store.stats(25);
        const slots = config.earlyBirdSlots ?? 0;
        return json(200, { ...st, earlyBirdLeft: slots > 0 && config.earlyBirdPriceSen !== undefined ? Math.max(0, slots - st.paid) : null });
      }
      case '/api/admin/reset-devices': {
        if (!code || !(await store.getLicense(code))) return json(404, { error: 'invalid_code' });
        await store.clearDevices(code);
        await audit('reset-devices', code);
        return json(200, { ok: true });
      }
      case '/api/admin/lookup': {
        const email = str(body.email, 120);
        const orders = email ? await store.findOrdersByEmail(email) : code ? [await orderOfCode(code)].filter((o): o is Order => o !== null) : [];
        const results = [];
        for (const o of orders) {
          if (!o.licenseCode) {
            results.push({ orderId: o.id, email: o.email, status: 'unpaid', note: (await store.getMeta(o.id)).note });
            continue;
          }
          const license = await store.getLicense(o.licenseCode);
          const devices = await store.listDevices(o.licenseCode);
          const meta = await store.getMeta(o.id);
          results.push({ orderId: o.id, email: o.email, name: o.name, code: o.licenseCode, status: license?.status ?? 'unknown', note: meta.note, source: meta.source, devices: devices.map((d) => ({ label: d.label, activatedAt: d.activatedAt })) });
        }
        return json(200, { results });
      }
      case '/api/admin/resend': {
        const order = await store.getOrder(str(body.orderId, 40));
        if (!order?.licenseCode) return json(404, { error: 'not_found' });
        await mailer.sendCode(order.email, order.name, order.licenseCode);
        await store.updateOrder(order.id, { emailSentAt: deps.now().toISOString() });
        await audit('resend', order.id);
        return json(200, { ok: true });
      }
      default:
        return json(404, { error: 'not_found' });
    }
  }

  // ---------- usage counting (D-94): counters and one random id per install; no cookies, emails or addresses stored ----------

  async function countVisit(req: Request, kind: 'view' | 'start') {
    if (BOT.test(req.headers.get('user-agent') ?? '')) return;
    try {
      await store.countHit(deps.now().toISOString(), kind);
    } catch (e) {
      console.error('hit count failed', e); // never stop the page for a counter
    }
  }

  async function ping(req: Request, json: Json): Promise<Response> {
    const limitKey = `ping:${clientKey(req)}`;
    if (await rateLimited(limitKey, PING_LIMIT)) return json(429, { error: 'rate_limited' });
    await store.recordFailure(limitKey, deps.now().toISOString());
    const body = await readJson(req);
    const id = typeof body.id === 'string' ? body.id : '';
    const version = typeof body.version === 'string' ? body.version : '';
    const lang = typeof body.lang === 'string' ? body.lang : '';
    const platform = typeof body.platform === 'string' ? body.platform : '';
    if (!/^[A-Za-z0-9]{16,40}$/.test(id) || !/^[0-9A-Za-z.\-]{1,20}$/.test(version) || !['ms', 'en'].includes(lang) || !['android', 'ios', 'desktop', 'other'].includes(platform)) {
      return json(400, { error: 'invalid_input' });
    }
    await store.recordPing({ id, at: deps.now().toISOString(), version, lang, platform });
    return json(200, { ok: true });
  }

  async function audit(action: string, target: string) {
    try {
      await store.logAdmin(deps.now().toISOString(), action, target);
    } catch (e) {
      console.error('admin log failed', e); // the action itself already succeeded
    }
  }

  async function orderOfCode(code: string): Promise<Order | null> {
    const license = await store.getLicense(code);
    return license ? store.getOrder(license.orderId) : null;
  }
}
