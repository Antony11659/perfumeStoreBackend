import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import erpRoutes from "../src/modules/erp/erpRoutes.js";

test("staff recovery requires confirmation and only releases the observed inactive attempt", async t => {
  const app = Fastify();
  t.after(() => app.close());
  const row = {
    order_id: "37", state: "blocked", attempts: 1, posting_number: null, message_id: null, lease_token: null,
  };
  const db = {
    from(table) {
      assert.equal(table, "website_telegram_notifications");
      const filters = [];
      return {
        update(values) { this.values = values; return this; },
        eq(key, value) { filters.push(() => row[key] === value); return this; },
        is(key, value) { return this.eq(key, value); },
        not(key, operator, value) { filters.push(() => row[key] !== value); return this; },
        lt(key, value) { filters.push(() => row[key] < value); return this; },
        select() { return this; },
        maybeSingle() { return this; },
        async abortSignal() {
          if (!filters.every(matches => matches())) return { data: null };
          Object.assign(row, this.values);
          return { data: { order_id: row.order_id } };
        },
      };
    },
  };
  const getUser = async () => ({ data: { user: { id: "staff", app_metadata: { erp_staff: true } } } });
  await app.register(erpRoutes, { prefix: "/erp", db, getUser });
  const headers = { authorization: "Bearer fake.staff.token" };
  const payload = { attempts: 1, state: "blocked", checkedChat: true };
  const retry = (body = payload, auth = headers) => app.inject({
    method: "POST", url: "/erp/website-orders/37/telegram/retry", headers: auth, payload: body,
  });
  assert.equal((await retry(payload, {})).statusCode, 401);
  assert.equal((await retry({ ...payload, checkedChat: false })).statusCode, 400);
  assert.equal((await retry({ ...payload, attempts: 2 })).statusCode, 409);
  const results = await Promise.all([retry(), retry()]);
  assert.deepEqual(results.map(r => r.statusCode).sort(), [200, 409]);
  assert.equal(row.state, "pending");
  row.state = "sending";
  row.lease_until = "2099-01-01T00:00:00Z";
  assert.equal((await retry({ ...payload, state: "sending" })).statusCode, 409);
  row.lease_until = "2001-01-01T00:00:00Z";
  assert.equal((await retry({ ...payload, state: "sending" })).statusCode, 200);
  row.state = "blocked";
  row.message_id = 123;
  assert.equal((await retry()).statusCode, 409);
  assert.equal((await retry({ ...payload, hasMessage: true })).statusCode, 200);
  assert.equal(row.state, "sent");
  assert.equal(row.message_id, 123);
});
