"""Only a private, socket-only initdb cluster. No application environment or credentials."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
import uuid

MIGRATION = Path(__file__).resolve().parents[1] / "supabase/migrations/20261218000000_ozon_production_cycles.sql"
DOCS = Path(__file__).resolve().parents[1] / "docs"
RECOVERY = DOCS / "ozon-production-cycles-recovery.sql"
PREFLIGHT = DOCS / "ozon-production-cycles-preflight.sql"
DAY = "(clock_timestamp() AT TIME ZONE 'Europe/Moscow')::date"
# Relevant December 10 table/privilege contract. No production data.
BASE = """
CREATE TABLE shops (code text, marketplace text, is_active boolean);
INSERT INTO shops SELECT code, 'ozon', true
FROM unnest(ARRAY['raspiv','motive','laDeParfum','dubaiOil']) code;
CREATE TABLE ozon_session (id integer PRIMARY KEY, updated_at timestamptz, shops jsonb);
CREATE TABLE production_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), source text NOT NULL CHECK (source='ozon_fbs'),
  session_date date NOT NULL, created_at timestamptz, updated_at timestamptz NOT NULL,
  snapshot_version smallint NOT NULL DEFAULT 1, last_write_id uuid,
  raw_shops jsonb NOT NULL, perfume_by_sku jsonb,
  total_orders bigint NOT NULL, total_product_units bigint NOT NULL,
  UNIQUE(source,session_date),
  CHECK ((last_write_id IS NULL AND created_at IS NULL AND perfume_by_sku IS NULL)
    OR (last_write_id IS NOT NULL AND created_at IS NOT NULL AND perfume_by_sku IS NOT NULL))
);
ALTER TABLE production_sessions ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE ON ozon_session TO service_role;
GRANT SELECT, INSERT, UPDATE(updated_at,snapshot_version,last_write_id,raw_shops,
  perfume_by_sku,total_orders,total_product_units) ON production_sessions TO service_role;
CREATE FUNCTION save_ozon_production_session_v1(uuid,date,uuid,jsonb,jsonb)
RETURNS jsonb LANGUAGE sql AS 'SELECT NULL::jsonb';
REVOKE ALL ON FUNCTION save_ozon_production_session_v1(uuid,date,uuid,jsonb,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION save_ozon_production_session_v1(uuid,date,uuid,jsonb,jsonb) TO service_role;
"""


def posting(number, quantity=1):
    return dict(order_id=1, order_number="same-order", posting_number=number, scanit="ii0001",
                status="awaiting_deliver", products=[dict(sku=10, quantity=quantity)])


def shops(*orders):
    return [dict(shop="raspiv", orders=orders), dict(shop="motive", orders=[]),
            dict(shop="laDeParfum", orders=[]), dict(shop="dubaiOil", orders=[])]


def literal(value):
    return "'" + json.dumps(value).replace("'", "''") + "'::jsonb"


def save(snapshot, expected=None, token=None, day=DAY):
    expected = f"'{uuid.UUID(expected)}'" if expected else "NULL"
    return f"""SET ROLE service_role;
        SELECT save_ozon_production_session_v2('{token or uuid.uuid4()}', {day}, {expected},
            {literal(snapshot)}, '{{"10":{{"perfumeId":7,"volumeMl":3,"name":"Fixture"}}}}');"""


class ProductionCycles(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory(prefix="ozon-cycles-", dir="/tmp")
        cls.addClassCleanup(temp.cleanup)
        data = Path(temp.name) / "data"
        cls.run_local("initdb", "-D", data, "-U", "fixture", "-A", "trust", "--no-locale")
        cls.run_local("pg_ctl", "-D", data, "-l", Path(temp.name) / "pg.log", "-o",
                      f"-c listen_addresses='' -k {temp.name}", "-w", "start")
        cls.addClassCleanup(cls.run_local, "pg_ctl", "-D", data, "-m", "fast", "-w", "stop")
        cls.psql = ["psql", "-XAtq", "-v", "ON_ERROR_STOP=1", "-U", "fixture",
                    "-h", temp.name, "-d", "postgres"]
        cls.query("CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;")

    @staticmethod
    def run_local(*args, sql=None):
        result = subprocess.run(args, input=sql, text=True, capture_output=True, timeout=30,
                                env={"PATH": os.environ["PATH"]})
        if result.returncode:
            raise RuntimeError(result.stderr)
        return result.stdout.strip()

    @classmethod
    def query(cls, sql):
        return cls.run_local(*cls.psql, sql=sql)

    def setUp(self):
        self.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public; GRANT USAGE ON SCHEMA public TO PUBLIC;" + BASE)

    def migrate(self):
        self.run_local(*self.psql, "-f", MIGRATION)

    def active(self):
        return self.query("SELECT id FROM production_sessions WHERE status='active'")

    def state(self):
        return self.query("""SELECT jsonb_agg(to_jsonb(s) ORDER BY id) FROM production_sessions s;
                            SELECT to_jsonb(o) FROM ozon_session o;""")

    def test_three_cycles_and_statistics(self):
        self.migrate()
        first = shops(posting("A", 2), posting("B", 3))
        first[0]["orders"][0]["products"].append(dict(sku=11, quantity=2))
        first[1]["orders"] = [posting("A", 5)]
        second = shops(posting("A", 1), posting("C", 2))
        third = shops(posting("C", 2))
        previous = None
        for snapshot in (first, second, third):
            result = json.loads(self.query(save(snapshot, previous)))
            self.assertEqual(result["status"], "saved")
            self.assertEqual(result["session"]["id"], 1)
            previous = self.active()
            self.assertEqual(self.query("""SELECT count(*) FROM production_sessions p JOIN ozon_session o
              ON p.raw_shops=o.shops AND p.updated_at=o.updated_at WHERE p.status='active'"""), "1")
        rows = json.loads(self.query("SELECT jsonb_agg(to_jsonb(s) ORDER BY updated_at) FROM production_sessions s"))
        self.assertEqual(len(set(r["id"] for r in rows)), 3)
        self.assertEqual([r["status"] for r in rows], ["closed", "closed", "active"])
        self.assertEqual([r["closed_at"] for r in rows], [rows[1]["created_at"], rows[2]["created_at"], None])
        self.assertEqual([r["total_orders"] for r in rows], [3, 2, 1])
        self.assertEqual([r["total_product_units"] for r in rows], [12, 3, 2])
        for r, snapshot in zip(rows, (first, second, third)):
            self.assertEqual(r["raw_shops"], json.loads(json.dumps(snapshot)))
            self.assertEqual(r["perfume_by_sku"]["10"]["volumeMl"], 3)
            self.assertEqual(r["created_at"], r["updated_at"])
        stats = json.loads(self.query(f"SET ROLE service_role; SELECT to_jsonb(s) FROM ozon_production_daily_stats({DAY}) s"))
        self.assertEqual(stats, dict(unique_orders=4, unique_bottles=11,
                         inconsistent_postings=[dict(shop="raspiv", posting_number="A")]))
        with self.assertRaisesRegex(RuntimeError, "production_sessions_one_active"):
            self.query("UPDATE production_sessions SET status='active', closed_at=NULL WHERE status='closed'")
        with self.assertRaisesRegex(RuntimeError, "permission denied"):
            self.query("SET ROLE service_role; UPDATE production_sessions SET raw_shops='[]'")

    def test_replay_conflict_and_concurrency(self):
        self.migrate()
        token = uuid.uuid4()
        statement = save(shops(posting("A")), token=token)
        original = json.loads(self.query(statement))
        before = self.state()
        replay = json.loads(self.query(statement))
        self.assertEqual(replay, dict(status="replayed", session=original["session"]))
        with self.assertRaisesRegex(RuntimeError, "different data"):
            self.query(save(shops(posting("B")), token=token))
        self.assertEqual(self.state(), before)
        version = self.active()
        with ThreadPoolExecutor(2) as pool:
            outcomes = list(pool.map(self.query, [save(shops(posting(n)), version) for n in ("B", "C")]))
        self.assertCountEqual([json.loads(r)["status"] for r in outcomes], ["saved", "stale"])
        before = self.state()
        self.assertEqual(json.loads(self.query(statement))["status"], "stale")
        self.assertEqual(self.state(), before)
        self.assertEqual(self.query("SELECT count(*) FROM production_sessions"), "2")

    def test_validation_and_atomic_failure(self):
        self.migrate()
        self.query(save(shops(posting("A"))))
        previous = self.active()
        before = self.state()
        for bad in [[], shops(), shops(posting("B", 0)), shops(posting("B"), posting("B"))]:
            with self.assertRaisesRegex(RuntimeError, "Invalid product|Empty snapshot|Invalid Ozon shop set"):
                self.query(save(bad, previous))
            self.assertEqual(self.state(), before)
        self.query("""ALTER TABLE ozon_session ADD CONSTRAINT forced_failure
                      CHECK (shops->0->'orders'->0->>'posting_number' <> 'B')""")
        with self.assertRaisesRegex(RuntimeError, "forced_failure"):
            self.query(save(shops(posting("B")), previous))
        self.assertEqual(self.state(), before)

    def test_only_exact_four_shop_set_allowed_without_reordering(self):
        self.migrate()
        batch = list(reversed(shops(posting("A"))))
        self.query(save(batch))
        version = self.active()
        before = self.state()
        self.assertEqual(json.loads(self.query("SELECT shops FROM ozon_session")), json.loads(json.dumps(batch)))
        for bad in [batch[1:], batch + [batch[0]], batch[1:] + [batch[1]],
                    batch[1:] + [dict(shop="extra", orders=[])]]:
            with self.assertRaisesRegex(RuntimeError, "Invalid Ozon shop set"):
                self.query(save(bad, version))
            self.assertEqual(self.state(), before)

    def test_preflight_permissions_and_guarded_recovery(self):
        self.query(f"""INSERT INTO production_sessions
          (source,session_date,updated_at,raw_shops,total_orders,total_product_units)
          VALUES ('ozon_fbs',{DAY}-1,now()-interval '1 day',{literal(shops(posting("A")))},1,1);
          INSERT INTO ozon_session SELECT 1,updated_at,raw_shops FROM production_sessions;""")
        original = self.state()
        report = "BEGIN READ ONLY; " + PREFLIGHT.read_text() + "\nROLLBACK;"
        self.assertIn('"matches_latest": true', self.query(report))
        self.migrate()
        self.assertIn('"active_is_latest": true', self.query(report))
        self.assertEqual(self.query("""SELECT has_function_privilege('service_role',
          'save_ozon_production_session_v1_disabled(uuid,date,uuid,jsonb,jsonb)','EXECUTE')"""), "f")
        self.run_local(*self.psql, "-f", RECOVERY)
        self.assertEqual(self.state(), original)
        self.assertEqual(self.query("""SELECT has_function_privilege('service_role',
          'save_ozon_production_session_v1(uuid,date,uuid,jsonb,jsonb)','EXECUTE')"""), "t")
        self.migrate()
        self.query(save(shops(posting("B")), self.active()))
        before = self.state()
        with self.assertRaisesRegex(RuntimeError, "Cannot reverse"):
            self.run_local(*self.psql, "-f", RECOVERY)
        self.assertEqual(self.state(), before)

    def test_unsafe_privileges_abort_cutover(self):
        self.query("GRANT UPDATE ON production_sessions TO service_role")
        with self.assertRaisesRegex(RuntimeError, "Unexpected service_role"):
            self.migrate()
        self.assertEqual(self.query("SELECT count(*) FROM pg_proc WHERE proname='save_ozon_production_session_v1'"), "1")

    def test_migration_and_moscow_rollover(self):
        self.query(f"""INSERT INTO production_sessions
          (source,session_date,updated_at,raw_shops,total_orders,total_product_units)
          SELECT 'ozon_fbs', {DAY}-n, (({DAY}-n)+time '23:59:59') AT TIME ZONE 'Europe/Moscow',
                 {literal(shops(posting("A")))},1,1 FROM generate_series(1,2) n;
          INSERT INTO ozon_session SELECT 1, updated_at, raw_shops FROM production_sessions
          ORDER BY updated_at DESC LIMIT 1;""")
        previous = self.query("SELECT id FROM production_sessions ORDER BY updated_at DESC LIMIT 1")
        self.migrate()
        self.assertEqual(previous, self.active())
        before = self.state()
        self.assertEqual(json.loads(self.query(save(shops(posting("B")), previous, day=DAY+"-1")))["status"], "stale")
        self.assertEqual(self.state(), before)
        self.assertEqual(json.loads(self.query(save(shops(posting("A", 4)), previous)))["status"], "saved")
        self.assertEqual(self.query("SELECT count(*) FROM production_sessions WHERE legacy_daily AND created_at IS NULL"), "2")
        self.assertEqual(self.query("SELECT count(*) FROM production_sessions WHERE legacy_daily AND status='closed' AND closed_at IS NULL"), "1")
        self.assertEqual(self.query(f"SELECT unique_bottles FROM ozon_production_daily_stats({DAY})"), "4")
        self.assertEqual(self.query(f"SELECT unique_bottles FROM ozon_production_daily_stats({DAY}-1)"), "1")

    def test_migration_refuses_unmatched_singleton(self):
        self.query("INSERT INTO ozon_session VALUES (1,now(),'[]')")
        with self.assertRaisesRegex(RuntimeError, "Unrecorded Ozon singleton"):
            self.migrate()
        self.assertEqual(self.query("SELECT count(*) FROM ozon_session"), "1")
        self.assertEqual(self.query("SELECT count(*) FROM pg_proc WHERE proname='save_ozon_production_session_v1'"), "1")

    def test_midnight_retry_of_committed_write_does_not_create_a_new_day(self):
        self.migrate()
        token = uuid.uuid4()
        snapshot = shops(posting("A"))
        yesterday = DAY + "-1"
        instant = f"(({yesterday}) + time '23:59:59') AT TIME ZONE 'Europe/Moscow'"
        self.query(f"""INSERT INTO production_sessions
          (source,session_date,created_at,updated_at,status,last_write_id,raw_shops,
           perfume_by_sku,total_orders,total_product_units)
          VALUES ('ozon_fbs',{yesterday},{instant},{instant},'active','{token}',{literal(snapshot)},
                  '{{"10":{{"perfumeId":7,"volumeMl":3,"name":"Fixture"}}}}',1,1);
          INSERT INTO ozon_session SELECT 1,updated_at,raw_shops FROM production_sessions;""")
        before = self.state()
        replay = json.loads(self.query(save(snapshot, token=token, day=yesterday)))
        self.assertEqual(replay["status"], "replayed")
        self.assertEqual(self.state(), before)
        self.assertEqual(self.query(f"SELECT unique_orders FROM ozon_production_daily_stats({DAY})"), "0")


if __name__ == "__main__":
    unittest.main(verbosity=2)
