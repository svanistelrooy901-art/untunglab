import { describe, expect, it } from 'vitest';
import { verifyLicense } from '../../../src/license/token';
import { md5 } from '../md5';
import { makeWorld } from './world';

describe('md5', () => {
  it('matches the standard test vectors', () => {
    expect(md5('')).toBe('d41d8cd98f00b204e9800998ecf8427e');
    expect(md5('abc')).toBe('900150983cd24fb0d6963f7d28e17f72');
    expect(md5('The quick brown fox jumps over the lazy dog')).toBe('9e107d9d372bb6826bd81d3542a419d6');
    expect(md5('a'.repeat(100))).toBe('36a92cc94a9e0fa21f625f8bfb007adf');
    expect(md5('ayam-ñ-🍗')).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe('POST /api/order', () => {
  it('creates a pending order and a ToyyibPay bill for exactly the price, with our callback and return URLs', async () => {
    const w = await makeWorld();
    const res = await w.call('POST', '/api/order', { name: 'Aminah', email: 'aminah@example.com', phone: '0123456789' });
    expect(res.status).toBe(200);
    const body = await w.json(res);
    expect(body.payUrl).toBe('https://dev.toyyibpay.com/BILL123');
    expect(body.orderId).toMatch(/^[0-9a-f]{32}$/);
    expect(w.bills).toHaveLength(1);
    expect(w.bills[0]).toMatchObject({ amountSen: 5900, orderId: body.orderId, email: 'aminah@example.com', callbackUrl: 'https://api.example.com/api/toyyibpay/callback', returnUrl: 'https://api.example.com/terima' });
    expect((await w.store.getOrder(body.orderId))?.status).toBe('pending');
  });
  it('the price comes from the server; a price in the request is ignored', async () => {
    const w = await makeWorld();
    await w.call('POST', '/api/order', { name: 'A', email: 'a@b.co', phone: '0123456789', amountSen: 1, price: 1 });
    expect(w.bills[0]!.amountSen).toBe(5900);
  });
  it('refuses a missing name, a bad email or a bad phone, and creates nothing', async () => {
    const w = await makeWorld();
    for (const bad of [{ name: '', email: 'a@b.co', phone: '0123456789' }, { name: 'A', email: 'nope', phone: '0123456789' }, { name: 'A', email: 'a@b.co', phone: 'abc' }, {}]) {
      const res = await w.call('POST', '/api/order', bad);
      expect(res.status).toBe(400);
    }
    expect(w.bills).toHaveLength(0);
  });
  it('if ToyyibPay cannot make the bill, the buyer sees a clear failure', async () => {
    const w = await makeWorld();
    w.state.billCode = '';
    const res = await w.call('POST', '/api/order', { name: 'A', email: 'a@b.co', phone: '0123456789' });
    expect([502, 500]).toContain(res.status);
  });
});

describe('ToyyibPay callback', () => {
  it('a verified, confirmed payment issues one licence code and emails it once', async () => {
    const w = await makeWorld();
    const { orderId, code } = await w.buy();
    expect(code).toMatch(/^UL-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(w.sent).toEqual([{ to: 'aminah@example.com', code }]);
    expect((await w.store.getOrder(orderId))?.status).toBe('paid');
  });
  it('the same callback delivered twice (or in parallel) gives the same code and one email', async () => {
    const w = await makeWorld();
    const o = await w.order();
    w.confirmPaid(o.orderId);
    await Promise.all([w.callback(w.callbackBody(o)), w.callback(w.callbackBody(o)), w.callback(w.callbackBody(o))]);
    const status = await w.json(await w.call('GET', `/api/order/${o.orderId}`));
    expect(w.sent).toHaveLength(1);
    expect(w.sent[0]!.code).toBe(status.code);
    expect(w.store.licenseCount()).toBe(1);
  });
  it('a wrong hash is refused and issues nothing', async () => {
    const w = await makeWorld();
    const o = await w.order();
    w.confirmPaid(o.orderId);
    const res = await w.callback(w.callbackBody(o, { hash: 'deadbeef' }));
    expect(res.status).toBe(400);
    expect(w.store.licenseCount()).toBe(0);
  });
  it('a hash made with the wrong secret is refused', async () => {
    const w = await makeWorld({ toyyibSecret: 'another' });
    const o = await w.order();
    w.confirmPaid(o.orderId);
    expect((await w.callback(w.callbackBody(o))).status).toBe(400);
  });
  it('failed or pending payments issue nothing', async () => {
    const w = await makeWorld();
    for (const status of ['2', '3', '4']) {
      const o = await w.order();
      await w.callback(w.callbackBody(o, { status }));
      expect((await w.json(await w.call('GET', `/api/order/${o.orderId}`))).status).toBe('pending');
    }
    expect(w.store.licenseCount()).toBe(0);
  });
  it('polling the order confirms a paid bill even if the callback never arrives', async () => {
    const w = await makeWorld();
    const o = await w.order();
    expect((await w.json(await w.call('GET', `/api/order/${o.orderId}`))).status).toBe('pending');
    w.confirmPaid(o.orderId);
    const r = await w.json(await w.call('GET', `/api/order/${o.orderId}`));
    expect(r.status).toBe('paid');
    await w.call('GET', `/api/order/${o.orderId}`);
    expect(w.store.licenseCount()).toBe(1);
  });
  it('a genuine-looking callback that ToyyibPay does not confirm issues nothing', async () => {
    const w = await makeWorld();
    const o = await w.order();
    w.state.transactions = [];
    await w.callback(w.callbackBody(o));
    expect(w.store.licenseCount()).toBe(0);
  });
  it('a payment for the wrong amount, wrong order or unpaid status issues nothing', async () => {
    const w = await makeWorld();
    const o = await w.order();
    w.confirmPaid(o.orderId, { amountSen: 100 });
    await w.callback(w.callbackBody(o));
    w.confirmPaid('someone-else');
    await w.callback(w.callbackBody(o));
    w.confirmPaid(o.orderId, { status: '3' });
    await w.callback(w.callbackBody(o));
    expect(w.store.licenseCount()).toBe(0);
  });
  it('a callback for an order we never created is acknowledged and ignored', async () => {
    const w = await makeWorld();
    w.confirmPaid('ghost');
    const res = await w.callback(w.callbackBody({ orderId: 'ghost' }));
    expect(res.status).toBe(200);
    expect(w.store.licenseCount()).toBe(0);
  });
  it('an email failure does not lose the licence; the code is still on the order and can be resent', async () => {
    const w = await makeWorld();
    w.setMailFails(true);
    const { orderId, code } = await w.buy();
    expect(code).toMatch(/^UL-/);
    expect(w.sent).toHaveLength(0);
    w.setMailFails(false);
    const res = await w.admin('/api/admin/resend', { orderId });
    expect(res.status).toBe(200);
    expect(w.sent).toEqual([{ to: 'aminah@example.com', code }]);
  });
});

describe('GET /api/order/:id', () => {
  it('is pending before payment and shows the code after', async () => {
    const w = await makeWorld();
    const o = await w.order();
    expect(await w.json(await w.call('GET', `/api/order/${o.orderId}`))).toEqual({ status: 'pending' });
    w.confirmPaid(o.orderId);
    await w.callback(w.callbackBody(o));
    const after = await w.json(await w.call('GET', `/api/order/${o.orderId}`));
    expect(after.status).toBe('paid');
    expect(after.code).toMatch(/^UL-/);
  });
  it('an unknown order id says nothing about others', async () => {
    const w = await makeWorld();
    expect((await w.call('GET', '/api/order/ffffffffffffffffffffffffffffffff')).status).toBe(404);
  });
});

describe('POST /api/activate', () => {
  const activate = (w: Awaited<ReturnType<typeof makeWorld>>, code: string, deviceId: string, deviceLabel = 'Telefon', ip = '1.1.1.1') =>
    w.call('POST', '/api/activate', { code, deviceId, deviceLabel }, { 'cf-connecting-ip': ip });

  it('returns a token the app can verify offline for that device only', async () => {
    const w = await makeWorld();
    const { code } = await w.buy();
    const res = await activate(w, code, 'dev-1');
    expect(res.status).toBe(200);
    const body = await w.json(res);
    expect(body.devices).toEqual({ used: 1, max: 2 });
    expect(body.codeHint).toBe(code.slice(-4));
    expect(await verifyLicense(body.token, w.keys.publicJwk, 'dev-1')).toMatchObject({ ok: true, payload: { plan: 'lifetime', deviceId: 'dev-1' } });
    expect(await verifyLicense(body.token, w.keys.publicJwk, 'dev-2')).toEqual({ ok: false, reason: 'wrong_device' });
  });
  it('accepts the code as people type it', async () => {
    const w = await makeWorld();
    const { code } = await w.buy();
    const typed = code.toLowerCase().replace(/-/g, ' ');
    expect((await activate(w, typed, 'dev-1')).status).toBe(200);
  });
  it('allows two devices, refuses a third and names the devices already using it', async () => {
    const w = await makeWorld();
    const { code } = await w.buy();
    expect((await activate(w, code, 'dev-1', 'iPhone Aminah')).status).toBe(200);
    expect((await activate(w, code, 'dev-2', 'iPad')).status).toBe(200);
    const third = await activate(w, code, 'dev-3', 'Telefon lain');
    expect(third.status).toBe(409);
    const body = await w.json(third);
    expect(body.error).toBe('device_limit');
    expect(body.devices.map((d: { label: string }) => d.label).sort()).toEqual(['iPad', 'iPhone Aminah']);
    expect(JSON.stringify(body)).not.toContain('dev-1');
  });
  it('activating the same device again does not use another slot', async () => {
    const w = await makeWorld();
    const { code } = await w.buy();
    await activate(w, code, 'dev-1');
    await activate(w, code, 'dev-1');
    await activate(w, code, 'dev-1');
    expect((await activate(w, code, 'dev-2')).status).toBe(200);
  });
  it('a code that does not exist, or is malformed, is invalid', async () => {
    const w = await makeWorld();
    await w.buy();
    expect((await w.json(await activate(w, 'UL-AAAA-BBBB-CCCC', 'dev-1'))).error).toBe('invalid_code');
    expect((await w.json(await activate(w, 'rubbish', 'dev-1'))).error).toBe('invalid_code');
  });
  it('a revoked code cannot be activated on a new device', async () => {
    const w = await makeWorld();
    const { code } = await w.buy();
    await w.admin('/api/admin/revoke', { code });
    const res = await activate(w, code, 'dev-1');
    expect(res.status).toBe(403);
    expect((await w.json(res)).error).toBe('revoked');
  });
  it('too many wrong guesses from one address are stopped, then allowed again after the window', async () => {
    const w = await makeWorld();
    const { code } = await w.buy();
    for (let i = 0; i < 10; i++) expect((await activate(w, 'UL-AAAA-BBBB-CCCC', 'd', 'p', '9.9.9.9')).status).toBe(404);
    expect((await activate(w, code, 'dev-1', 'p', '9.9.9.9')).status).toBe(429);
    expect((await activate(w, code, 'dev-1', 'p', '8.8.8.8')).status).toBe(200); // another address is unaffected
    w.advance(61);
    expect((await activate(w, code, 'dev-1', 'p', '9.9.9.9')).status).toBe(200);
  });
  it('needs a device id', async () => {
    const w = await makeWorld();
    const { code } = await w.buy();
    expect((await w.call('POST', '/api/activate', { code })).status).toBe(400);
  });
});

describe('POST /api/release', () => {
  it('frees a slot so another device can activate', async () => {
    const w = await makeWorld();
    const { code } = await w.buy();
    await w.call('POST', '/api/activate', { code, deviceId: 'dev-1', deviceLabel: 'a' });
    await w.call('POST', '/api/activate', { code, deviceId: 'dev-2', deviceLabel: 'b' });
    expect((await w.call('POST', '/api/release', { code, deviceId: 'dev-1' })).status).toBe(200);
    expect((await w.call('POST', '/api/activate', { code, deviceId: 'dev-3', deviceLabel: 'c' })).status).toBe(200);
  });
  it('cannot release a device that is not on the code, or with a wrong code', async () => {
    const w = await makeWorld();
    const { code } = await w.buy();
    await w.call('POST', '/api/activate', { code, deviceId: 'dev-1', deviceLabel: 'a' });
    expect((await w.call('POST', '/api/release', { code, deviceId: 'nobody' })).status).toBe(404);
    expect((await w.call('POST', '/api/release', { code: 'UL-AAAA-BBBB-CCCC', deviceId: 'dev-1' })).status).toBe(404);
  });
});

describe('admin', () => {
  it('needs the admin token', async () => {
    const w = await makeWorld();
    const { code } = await w.buy();
    expect((await w.call('POST', '/api/admin/revoke', { code })).status).toBe(401);
    expect((await w.call('POST', '/api/admin/revoke', { code }, { authorization: 'Bearer wrong' })).status).toBe(401);
    expect((await w.admin('/api/admin/revoke', { code })).status).toBe(200);
  });
  it('reset-devices clears every device on a code', async () => {
    const w = await makeWorld();
    const { code } = await w.buy();
    await w.call('POST', '/api/activate', { code, deviceId: 'dev-1', deviceLabel: 'a' });
    await w.call('POST', '/api/activate', { code, deviceId: 'dev-2', deviceLabel: 'b' });
    expect((await w.admin('/api/admin/reset-devices', { code })).status).toBe(200);
    expect((await w.call('POST', '/api/activate', { code, deviceId: 'dev-3', deviceLabel: 'c' })).status).toBe(200);
    expect((await w.call('POST', '/api/activate', { code, deviceId: 'dev-4', deviceLabel: 'd' })).status).toBe(200);
  });
  it('lookup finds a buyer by email and shows their code and devices', async () => {
    const w = await makeWorld();
    const { code } = await w.buy();
    await w.call('POST', '/api/activate', { code, deviceId: 'dev-1', deviceLabel: 'iPhone' });
    const found = await w.json(await w.admin('/api/admin/lookup', { email: 'aminah@example.com' }));
    expect(found.results[0]).toMatchObject({ code, status: 'active', devices: [{ label: 'iPhone' }] });
  });
  it('restore turns a revoked code active again', async () => {
    const w = await makeWorld();
    const { code } = await w.buy();
    await w.admin('/api/admin/revoke', { code });
    expect((await w.call('POST', '/api/activate', { code, deviceId: 'dev-1', deviceLabel: 'a' })).status).not.toBe(200);
    expect((await w.admin('/api/admin/restore', { code })).status).toBe(200);
    expect((await w.call('POST', '/api/activate', { code, deviceId: 'dev-1', deviceLabel: 'a' })).status).toBe(200);
  });
  it('stats needs the token and reports counts without leaking phone numbers', async () => {
    const w = await makeWorld();
    await w.buy();
    expect((await w.call('POST', '/api/admin/stats', {})).status).toBe(401);
    const res = await w.admin('/api/admin/stats', {});
    const st = await w.json(res);
    expect(st).toMatchObject({ orders: 1, paid: 1, pending: 0, revenueSen: 5900, activeLicenses: 1, revokedLicenses: 0, devices: 0 });
    expect(st.recent[0]).toMatchObject({ email: 'aminah@example.com', licenseStatus: 'active' });
    expect(JSON.stringify(st)).not.toContain('0123456789');
    expect(st.earlyBirdLeft === null || typeof st.earlyBirdLeft === 'number').toBe(true);
  });
  it('the admin page is served, unlisted, with no token or secret inside, and cannot be framed', async () => {
    const w = await makeWorld();
    const res = await w.call('GET', '/admin');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('noindex');
    expect(html).not.toContain('admin-token');
    expect(html).not.toContain('sekret');
    expect(html).not.toContain('localStorage');
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(res.headers.get('content-security-policy')).toContain("connect-src 'self'");
  });
  it('issue gives a free code (RM0): works in the app, is emailed, and does not use an early-bird place', async () => {
    const w = await makeWorld({ earlyBirdPriceSen: 3900, earlyBirdSlots: 15 });
    expect((await w.call('POST', '/api/admin/issue', { name: 'Mamu', email: 'mamu@example.com' })).status).toBe(401);
    expect((await w.admin('/api/admin/issue', { name: '', email: 'bad' })).status).toBe(400);
    const res = await w.admin('/api/admin/issue', { name: 'Mamu', email: 'mamu@example.com' });
    expect(res.status).toBe(200);
    const { code, emailed } = await w.json(res);
    expect(code).toMatch(/^UL-/);
    expect(emailed).toBe(true);
    expect(w.sent).toEqual([{ to: 'mamu@example.com', code }]);
    expect((await w.call('POST', '/api/activate', { code, deviceId: 'dev-1', deviceLabel: 'a' })).status).toBe(200);
    const st = await w.json(await w.admin('/api/admin/stats', {}));
    expect(st).toMatchObject({ orders: 1, paid: 0, complimentary: 1, revenueSen: 0, earlyBirdLeft: 15 });
    const found = await w.json(await w.admin('/api/admin/lookup', { email: 'mamu@example.com' }));
    expect(found.results[0]).toMatchObject({ code, status: 'active' });
  });
  it('issue still returns the code when the email fails', async () => {
    const w = await makeWorld();
    w.setMailFails(true);
    const body = await w.json(await w.admin('/api/admin/issue', { name: 'Mamu', email: 'mamu@example.com' }));
    expect(body.code).toMatch(/^UL-/);
    expect(body.emailed).toBe(false);
  });
  it('insights: 30 Malaysian days with zeros filled, sources, bought-but-not-activated and email problems', async () => {
    const w = await makeWorld();
    expect((await w.call('POST', '/api/admin/insights', {})).status).toBe(401);
    const o = (await w.json(await w.call('POST', '/api/order', { ...w.buyerInfo, src: 'FB' }))) as { orderId: string };
    w.confirmPaid(o.orderId);
    await w.callback(w.callbackBody(o));
    w.setMailFails(true);
    const o2 = (await w.json(await w.call('POST', '/api/order', { ...w.buyerInfo, email: 'b@example.com', src: '<script>' }))) as { orderId: string };
    w.confirmPaid(o2.orderId);
    await w.callback(w.callbackBody(o2));
    const i = await w.json(await w.admin('/api/admin/insights', {}));
    expect(i.daily).toHaveLength(30);
    expect(i.daily[29]).toEqual({ day: '2026-09-30', created: 2, paid: 2, revenueSen: 11800 });
    expect(i.daily[0]).toEqual({ day: '2026-09-01', created: 0, paid: 0, revenueSen: 0 });
    expect(i.sources).toEqual([{ source: 'fb', orders: 1, paid: 1 }, { source: '', orders: 1, paid: 1 }]);
    expect(i.unactivated).toHaveLength(2);
    expect(i.emailPending).toHaveLength(1);
    expect(i.emailPending[0]).toMatchObject({ email: 'b@example.com' });
    expect(JSON.stringify(i)).not.toContain('0123456789');
  });
  it('notes are saved on an order and shown in lookup; actions are logged', async () => {
    const w = await makeWorld();
    const { code, orderId } = await w.buy();
    expect((await w.call('POST', '/api/admin/note', { orderId, note: 'x' })).status).toBe(401);
    expect((await w.admin('/api/admin/note', { orderId: 'nope', note: 'x' })).status).toBe(404);
    expect((await w.admin('/api/admin/note', { orderId, note: 'minta refund 8 Okt' })).status).toBe(200);
    const found = await w.json(await w.admin('/api/admin/lookup', { code }));
    expect(found.results[0]).toMatchObject({ note: 'minta refund 8 Okt' });
    await w.admin('/api/admin/revoke', { code });
    await w.admin('/api/admin/restore', { code });
    await w.admin('/api/admin/reset-devices', { code });
    await w.admin('/api/admin/resend', { orderId });
    const log = (await w.json(await w.admin('/api/admin/log', {}))).entries as { action: string; target: string }[];
    expect(log.map((l) => l.action)).toEqual(['resend', 'reset-devices', 'restore', 'revoke', 'note']);
    expect(log[3]).toMatchObject({ target: code });
  });
  it('export gives a CSV of every buyer and neutralises spreadsheet formulas', async () => {
    const w = await makeWorld();
    await w.call('POST', '/api/order', { name: '=HYPERLINK("http://evil")', email: 'x@example.com', phone: '0123456789', src: 'wa' });
    expect((await w.call('POST', '/api/admin/export', {})).status).toBe(401);
    const res = await w.admin('/api/admin/export', {});
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/csv');
    const csv = await res.text();
    const [head, row] = csv.trim().split('\r\n');
    expect(head).toBe('order_id,created_at,paid_at,name,email,phone,amount_rm,status,code,licence,devices,source,note');
    expect(row).toContain("'=HYPERLINK");
    expect(row).toContain('x@example.com');
    expect(row).toContain(',wa,');
  });
  it('is disabled when no admin token is configured', async () => {
    const w = await makeWorld({ adminToken: '' });
    expect((await w.call('POST', '/api/admin/lookup', { email: 'x' }, { authorization: 'Bearer ' })).status).toBe(401);
  });
});

describe('usage counting (no cookies, no personal data)', () => {
  const ping = (w: Awaited<ReturnType<typeof makeWorld>>, over: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
    w.call('POST', '/api/ping', { id: 'a1b2c3d4e5f60718', version: '0.1.0', lang: 'ms', platform: 'android', ...over }, headers);

  it('the free-trial button goes through /mula, which counts the click and sends the person to the app', async () => {
    const w = await makeWorld({ appUrl: 'https://app.example.com/' });
    expect(await (await w.call('GET', '/beli')).text()).toContain('href="/mula"');
    const res = await w.call('GET', '/mula');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://app.example.com/');
    expect(res.headers.get('set-cookie')).toBeNull();
    const u = await w.json(await w.admin('/api/admin/usage', {}));
    expect(u.totals).toMatchObject({ start: 1, view: 1 });
  });
  it('without an app address /mula falls back to the sales page', async () => {
    const w = await makeWorld();
    const res = await w.call('GET', '/mula');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('https://api.example.com/beli');
  });
  it('with the smeLab sales page set, / and /beli send people there and still count the visit (D-99)', async () => {
    const w = await makeWorld({ salesUrl: 'https://smelab.example.com/' });
    for (const path of ['/', '/beli']) {
      const res = await w.call('GET', path);
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe('https://smelab.example.com/#harga');
    }
    // The ?src= tag travels with the visitor, so smeLab can record where the buyer came from (D-102).
    for (const [path, to] of [['/beli?src=fb', 'https://smelab.example.com/?src=fb#harga'], ['/?src=TRBIO', 'https://smelab.example.com/?src=trbio#harga'], ['/beli?src=wa&x=1', 'https://smelab.example.com/?src=wa#harga']] as const) {
      expect((await w.call('GET', path)).headers.get('location')).toBe(to);
    }
    // Anything that is not a plain tag is dropped.
    for (const bad of ['a%20b', '%3Cscript%3E', 'x'.repeat(21), '']) {
      expect((await w.call('GET', `/beli?src=${bad}`)).headers.get('location')).toBe('https://smelab.example.com/#harga');
    }
    const u = await w.json(await w.admin('/api/admin/usage', {}));
    expect(u.totals.view).toBe(1 + 2 + 4); // only /beli counts a visit; / never did
    // Payments, licences and the return page stay on this server.
    expect((await w.call('GET', '/terima')).status).toBe(200);
    expect((await w.call('POST', '/api/activate', {})).status).toBe(400);
  });
  it('crawlers and link previews are not counted as visits', async () => {
    const w = await makeWorld();
    await w.call('GET', '/beli', undefined, { 'user-agent': 'WhatsApp/2.23 A' });
    await w.call('GET', '/beli', undefined, { 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1)' });
    await w.call('GET', '/beli', undefined, { 'user-agent': 'Mozilla/5.0 (Linux; Android 14) Chrome/120' });
    const u = await w.json(await w.admin('/api/admin/usage', {}));
    expect(u.totals.view).toBe(1);
  });
  it('ping records an install once and refreshes it later; bad input is refused', async () => {
    const w = await makeWorld();
    expect((await ping(w)).status).toBe(200);
    w.advance(60 * 24 * 3);
    expect((await ping(w, { version: '0.2.0', lang: 'en' })).status).toBe(200);
    expect((await ping(w, { id: 'B'.repeat(16), platform: 'ios' })).status).toBe(200);
    for (const bad of [{ id: 'short' }, { id: '<script>alert(1)</script>' }, { lang: 'fr' }, { platform: 'toaster' }, { version: 'x'.repeat(40) }]) {
      expect((await ping(w, bad)).status).toBe(400);
    }
    const u = await w.json(await w.admin('/api/admin/usage', {}));
    expect(u.installs).toMatchObject({ total: 2, activeWeek: 2 });
    expect(u.installs.byLang).toEqual([{ key: 'ms', n: 1 }, { key: 'en', n: 1 }].sort((x, y) => (x.n === y.n ? (x.key < y.key ? -1 : 1) : y.n - x.n)));
  });
  it('ping answers the app origin in CORS and is rate limited per address', async () => {
    const w = await makeWorld();
    const res = await ping(w, {}, { origin: 'https://app.example.com' });
    expect(res.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
    const ip = { 'cf-connecting-ip': '9.9.9.9' };
    let last = 200;
    for (let i = 0; i < 70; i++) last = (await ping(w, {}, ip)).status;
    expect(last).toBe(429);
    expect((await ping(w, {}, { 'cf-connecting-ip': '8.8.8.8' })).status).toBe(200);
  });
  it('usage needs the admin token and fills 30 days with zeros', async () => {
    const w = await makeWorld();
    expect((await w.call('POST', '/api/admin/usage', {})).status).toBe(401);
    await ping(w);
    const u = await w.json(await w.admin('/api/admin/usage', {}));
    expect(u.daily).toHaveLength(30);
    expect(u.daily[29]).toEqual({ day: '2026-09-30', view: 0, start: 0, installs: 1 });
    expect(u.daily[0]).toEqual({ day: '2026-09-01', view: 0, start: 0, installs: 0 });
    expect(JSON.stringify(u)).not.toContain('a1b2c3d4e5f60718');
  });
});

describe('browser access', () => {
  it('answers the app origin (and only it) in CORS, including preflight', async () => {
    const w = await makeWorld();
    const pre = await w.call('OPTIONS', '/api/activate', undefined, { origin: 'https://app.example.com' });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-origin')).toBe('https://app.example.com');
    const other = await w.call('OPTIONS', '/api/activate', undefined, { origin: 'https://evil.example.com' });
    expect(other.headers.get('access-control-allow-origin')).toBeNull();
  });
  it('unknown routes are 404', async () => {
    const w = await makeWorld();
    expect((await w.call('GET', '/api/nothing')).status).toBe(404);
  });
});

describe('sandbox diagnostics', () => {
  it('shows the provider error text only when debugErrors is on', async () => {
    for (const [debug, shown] of [[true, true], [false, false]] as const) {
      const w = await makeWorld({ debugErrors: debug });
      w.failBill?.('ToyyibPay createBill failed: HTTP 200, reply: KEY-DID-NOT-EXIST');
      const res = await w.call('POST', '/api/order', { name: 'A', email: 'a@b.co', phone: '0123456789' });
      expect(res.status).toBe(502);
      const j = await w.json(res);
      expect(Boolean(j.detail)).toBe(shown);
    }
  });
});

describe('early bird (D-80)', () => {
  const early = { priceSen: 4900, earlyBirdPriceSen: 3900, earlyBirdSlots: 2 };
  const buy = async (w: Awaited<ReturnType<typeof makeWorld>>, n: number) => {
    const res = await w.call('POST', '/api/order', { name: 'A', email: `a${n}@b.co`, phone: '0123456789' });
    return (await w.json(res)).orderId as string;
  };
  it('charges RM39 for the first slots of paid orders, then RM49', async () => {
    const w = await makeWorld(early);
    const o1 = await buy(w, 1);
    expect(w.bills[0]!.amountSen).toBe(3900);
    // a pending order does not use up a place
    const o2 = await buy(w, 2);
    expect(w.bills[1]!.amountSen).toBe(3900);
    await w.store.markOrderPaid(o1, 'UL-AAAA-BBBB-CCCC', '2026-10-06T00:00:00.000Z');
    const o3 = await buy(w, 3);
    expect(w.bills[2]!.amountSen).toBe(3900);
    await w.store.markOrderPaid(o2, 'UL-AAAA-BBBB-DDDD', '2026-10-06T00:00:00.000Z');
    await buy(w, 4);
    expect(w.bills[3]!.amountSen).toBe(4900);
    // the price of an order already created stays what it was
    expect((await w.store.getOrder(o3))?.amountSen).toBe(3900);
  });
  it('without early-bird config the normal price applies', async () => {
    const w = await makeWorld({ priceSen: 4900 });
    await buy(w, 1);
    expect(w.bills[0]!.amountSen).toBe(4900);
  });
  it('the buy page shows the early-bird price and places left, then the normal price', async () => {
    const w = await makeWorld(early);
    let html = await (await w.call('GET', '/beli')).text();
    expect(html).toContain('RM39');
    expect(html).toContain('2 pembeli pertama');
    expect(html).toContain('RM49');
    const o1 = await buy(w, 1);
    const o2 = await buy(w, 2);
    await w.store.markOrderPaid(o1, 'UL-AAAA-BBBB-CCCC', '2026-10-06T00:00:00.000Z');
    await w.store.markOrderPaid(o2, 'UL-AAAA-BBBB-DDDD', '2026-10-06T00:00:00.000Z');
    html = await (await w.call('GET', '/beli')).text();
    expect(html).not.toContain('early bird');
    expect(html).toContain('RM49');
  });
});

describe('pages', () => {
  it('the buy page shows the price from config and links nothing secret', async () => {
    const w = await makeWorld();
    const html = await (await w.call('GET', '/beli')).text();
    expect(html).toContain('RM59');
    expect(html).not.toContain('sekret');
    expect(html).not.toContain('admin-token');
  });
  it('the return page is served', async () => {
    const w = await makeWorld();
    const res = await w.call('GET', '/terima?order_id=abc&status_id=1');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
  });
});

describe('abuse limits and headers', () => {
  it('one address cannot create unlimited orders, another is unaffected, and the window expires', async () => {
    const w = await makeWorld();
    const ip = { 'cf-connecting-ip': '7.7.7.7' };
    const buyer = { name: 'Aminah', email: 'aminah@example.com', phone: '0123456789' };
    for (let i = 0; i < 8; i++) expect((await w.call('POST', '/api/order', buyer, ip)).status).toBe(200);
    expect((await w.call('POST', '/api/order', buyer, ip)).status).toBe(429);
    expect(w.bills).toHaveLength(8);
    expect((await w.call('POST', '/api/order', buyer, { 'cf-connecting-ip': '6.6.6.6' })).status).toBe(200);
    w.advance(61);
    expect((await w.call('POST', '/api/order', buyer, ip)).status).toBe(200);
  });
  it('guessing the admin token is stopped, even with the right token afterwards', async () => {
    const w = await makeWorld();
    const ip = { 'cf-connecting-ip': '5.5.5.5' };
    for (let i = 0; i < 10; i++) expect((await w.call('POST', '/api/admin/lookup', { email: 'x@y.com' }, { ...ip, authorization: 'Bearer guess' + i })).status).toBe(401);
    expect((await w.call('POST', '/api/admin/lookup', { email: 'x@y.com' }, { ...ip, authorization: 'Bearer admin-token' })).status).toBe(429);
    expect((await w.call('POST', '/api/admin/lookup', { email: 'x@y.com' }, { 'cf-connecting-ip': '4.4.4.4', authorization: 'Bearer admin-token' })).status).toBe(200);
  });
  it('pages and API replies cannot be framed or sniffed', async () => {
    const w = await makeWorld();
    for (const path of ['/beli', '/terima', '/nothing']) {
      const r = await w.call('GET', path);
      expect(r.headers.get('x-frame-options')).toBe('DENY');
      expect(r.headers.get('x-content-type-options')).toBe('nosniff');
      expect(r.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    }
  });
  it('/beli and /terima restrict script-src, not just frame-ancestors (no unscoped default-src)', async () => {
    const w = await makeWorld();
    for (const path of ['/beli', '/terima']) {
      const csp = (await w.call('GET', path)).headers.get('content-security-policy')!;
      expect(csp).toContain("default-src 'self'");
      expect(csp).toMatch(/script-src [^;]*'self'/);
      expect(csp).not.toMatch(/script-src[^;]*\*/);
    }
  });
});
