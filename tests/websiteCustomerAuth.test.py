"""Exercise customer authentication storage on the socket-only website order fixture."""

from importlib.util import module_from_spec, spec_from_file_location
import json
from pathlib import Path
import subprocess
import time
import unittest
from uuid import uuid4

spec = spec_from_file_location("payment_reservation", Path(__file__).with_name("websitePaymentReservation.test.py"))
payment = module_from_spec(spec)
spec.loader.exec_module(payment)

MIGRATION = payment.MIGRATIONS / "20261202020000_website_customer_auth.sql"
SERVICE = "SET ROLE service_role; "
ENROLL = "public.enroll_website_customer_v1"
CONSUME = "public.consume_website_auth_rate_limit_v1"
HASH = "fixture-encoded-hash"
TABLES = ("customer_credentials", "customer_sessions", "customer_auth_rate_limits")


class WebsiteCustomerAuthTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        fixture = payment.PaymentReservationTest
        cls.addClassCleanup(fixture.doClassCleanups)
        fixture.setUpClass()
        cls.query = fixture.query
        cls.psql = fixture.psql
        cls.query("""
            ALTER DEFAULT PRIVILEGES IN SCHEMA public
              GRANT ALL ON TABLES TO anon, authenticated, service_role;
            ALTER DEFAULT PRIVILEGES IN SCHEMA public
              GRANT EXECUTE ON FUNCTIONS TO anon, authenticated;
        """)
        fixture.run_tool(*cls.psql, "-f", MIGRATION)
        cls.query(SERVICE + f"SELECT {ENROLL}('+79991110100', '{HASH}', 'Historical contact')")
        fixture.run_tool(*cls.psql, "-f", payment.MIGRATIONS / "20261202030000_website_customer_profile.sql")


    def enroll_sql(self, phone, pin_hash=HASH, name="NULL"):
        return f"SELECT {ENROLL}('{phone}', '{pin_hash}', {name})"

    def consume_sql(self, key, limit=2, window=60):
        return f"SELECT {CONSUME}(decode('{key}', 'hex'), {limit}, {window})"

    def credential(self, phone):
        return self.query(f"""
            SELECT c.id, a.pin_hash FROM public.customers c
            JOIN public.customer_credentials a ON a.customer_id = c.id
            WHERE c.phone = '{phone}'
        """)

    def race(self, first_sql, second_sql):
        with subprocess.Popen(self.psql, env={}, text=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as first:
            try:
                first.stdin.write(f"BEGIN; {SERVICE}{first_sql}; SELECT 'held';\n")
                first.stdin.flush()
                first_output = first.stdout.readline().rstrip("\n")
                self.assertEqual(first.stdout.readline().strip(), "held")
                command = f"SET application_name = 'auth-race-second'; {SERVICE}{second_sql}"
                with subprocess.Popen([*self.psql, "-c", command], env={}, text=True,
                                      stdout=subprocess.PIPE, stderr=subprocess.PIPE) as second:
                    try:
                        deadline = time.monotonic() + 1.5
                        while time.monotonic() < deadline:
                            if self.query("""
                                SELECT EXISTS (
                                  SELECT FROM pg_stat_activity WHERE application_name = 'auth-race-second'
                                    AND cardinality(pg_blocking_pids(pid)) > 0
                                )
                            """) == "t":
                                break
                            time.sleep(0.01)
                        else:
                            self.fail("Second transaction did not wait for the first")
                        first.communicate("COMMIT;\n", timeout=10)
                        self.assertEqual(first.returncode, 0)
                        output, error = second.communicate(timeout=10)
                        self.assertEqual(second.returncode, 0, error)
                        return first_output, output.strip()
                    finally:
                        if second.poll() is None:
                            second.kill()
            finally:
                if first.poll() is None:
                    first.kill()

    def test_schema_and_private_permissions(self):
        for table in TABLES:
            with self.subTest(table=table):
                self.assertEqual(self.query(
                    f"SELECT relrowsecurity FROM pg_class WHERE oid = 'public.{table}'::regclass"
                ), "t")
                self.assertEqual(self.query(
                    "SELECT count(*) FROM pg_policies "
                    f"WHERE schemaname = 'public' AND tablename = '{table}'"
                ), "0")
                self.assertEqual(self.query(f"""
                    SELECT count(*) FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) acl
                    WHERE c.oid = 'public.{table}'::regclass AND acl.grantee = 0
                """), "0")
                for role in ("anon", "authenticated"):
                    self.assertEqual(self.query(f"""
                        SELECT has_any_column_privilege('{role}', 'public.{table}', 'SELECT,INSERT,UPDATE'),
                               has_table_privilege('{role}', 'public.{table}', 'DELETE,TRUNCATE')
                    """), "f|f")
                    with self.assertRaisesRegex(RuntimeError, "permission denied"):
                        self.query(f"SET ROLE {role}; SELECT * FROM public.{table}")
        for role in ("anon", "authenticated"):
            for call in (self.enroll_sql("+79991110001"), self.consume_sql("01" * 32)):
                with self.assertRaisesRegex(RuntimeError, "permission denied for function"):
                    self.query(f"SET ROLE {role}; {call}")
        self.assertEqual(self.query("""
            SELECT count(*) FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) acl
            WHERE p.oid IN ('public.enroll_website_customer_v1(text,text,text)'::regprocedure,
                            'public.consume_website_auth_rate_limit_v1(bytea,integer,integer)'::regprocedure)
              AND acl.grantee = 0
        """), "0")
        for statement in (
            "UPDATE public.customer_credentials SET pin_hash = 'replacement'",
            "DELETE FROM public.customer_credentials",
            "UPDATE public.customer_sessions SET token_hash = decode(repeat('00', 32), 'hex')",
            "DELETE FROM public.customer_sessions",
            "UPDATE public.customers SET phone_verified_at = now()",
        ):
            with self.subTest(statement=statement), self.assertRaisesRegex(RuntimeError, "permission denied"):
                self.query(SERVICE + statement)
        self.assertEqual(self.query("""
            SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND indexname IN (
              'customer_sessions_customer_id_idx', 'customer_sessions_expires_at_idx',
              'customer_auth_rate_limits_expires_at_idx'
            ) ORDER BY indexname
        """).splitlines(), [
            "customer_auth_rate_limits_expires_at_idx", "customer_sessions_customer_id_idx",
            "customer_sessions_expires_at_idx",
        ])

    def test_profile_display_name_is_independent_and_private(self):
        phone = "+79991110100"
        customer_id, original_hash = self.credential(phone).split("|")
        lookup = f"SELECT display_name IS NULL FROM public.customer_credentials WHERE customer_id = '{customer_id}'"
        self.assertEqual(self.query(SERVICE + lookup), "t")
        self.query(SERVICE + self.enroll_sql(phone, "replacement-hash", "'Replacement display name'"))
        self.assertEqual(self.query(SERVICE + lookup), "t")
        update = f"UPDATE public.customer_credentials SET display_name = 'Account name' WHERE customer_id = '{customer_id}'"
        for role in ("anon", "authenticated"):
            with self.assertRaisesRegex(RuntimeError, "permission denied"):
                self.query(f"SET ROLE {role}; {update}")
        self.query(SERVICE + update)
        self.assertEqual(self.query(f"""
            SELECT c.name, a.display_name FROM public.customers c
            JOIN public.customer_credentials a ON a.customer_id = c.id
            WHERE c.phone = '{phone}'
        """), "Historical contact|Account name")
        self.assertEqual(self.credential(phone), f"{customer_id}|{original_hash}")
        self.query(SERVICE + self.enroll_sql("+79991110101", name="' New display name '"))
        self.assertEqual(self.query("""
            SELECT a.display_name FROM public.customer_credentials a
            JOIN public.customers c ON c.id = a.customer_id WHERE c.phone = '+79991110101'
        """), "New display name")

    def test_enrollment_canonical_validation_and_rollback(self):
        for phone in ("79991110001", "+89991110001", "+7 9991110001", "+7９991110001", "+79991110001\n"):
            with self.subTest(phone=phone), self.assertRaisesRegex(RuntimeError, "Invalid canonical phone"):
                self.query(SERVICE + self.enroll_sql(phone))
        with self.assertRaisesRegex(RuntimeError, "customer_credentials_pin_hash_check"):
            self.query(SERVICE + self.enroll_sql("+79991110001", "012345"))
        self.assertEqual(self.query("SELECT count(*) FROM public.customers WHERE phone = '+79991110001'"), "0")
        self.assertEqual(self.query(SERVICE + self.enroll_sql("+79991110001", name="'Fixture'")), "")
        self.assertEqual(self.query("""
            SELECT c.name, c.phone_verified_at IS NULL, a.created_at IS NOT NULL
            FROM public.customers c JOIN public.customer_credentials a ON a.customer_id = c.id
            WHERE c.phone = '+79991110001'
        """), "Fixture|t|t")
        customer_id, pin_hash = self.credential("+79991110001").split("|")
        self.assertEqual(self.query(SERVICE + f"""
            SELECT pin_hash FROM public.customer_credentials WHERE customer_id = '{customer_id}'
        """), pin_hash)

    def test_guest_registration_preserves_profile_verification_and_pin(self):
        phone = "+79991110002"
        self.query(f"""
            INSERT INTO public.customers (name, phone, phone_verified_at, created_at, updated_at)
            VALUES ('Guest name', '{phone}', '2022-01-03T00:00:00Z', '2022-01-01T00:00:00Z', '2022-01-02T00:00:00Z')
        """)
        profile = f"SELECT to_jsonb(c) FROM public.customers c WHERE phone = '{phone}'"
        before = self.query(profile)
        self.assertEqual(self.query(SERVICE + self.enroll_sql(phone, name="'Enrollment name'")), "")
        credential = self.credential(phone)
        self.assertEqual(credential, f"{json.loads(before)['id']}|{HASH}")
        self.assertEqual(self.query(SERVICE + self.enroll_sql(phone, "replacement-hash", "'Changed name'")), "")
        self.assertEqual(self.credential(phone), credential)
        self.assertEqual(self.query(profile), before)

    def test_concurrent_enrollment_preserves_winning_pin(self):
        phone = "+79991110003"
        self.assertEqual(self.race(
            self.enroll_sql(phone, "winning-hash"), self.enroll_sql(phone, "losing-hash")
        ), ("", ""))
        self.assertTrue(self.credential(phone).endswith("|winning-hash"))
        self.assertEqual(self.query(f"SELECT count(*) FROM public.customers WHERE phone = '{phone}'"), "1")

    def test_concurrent_checkout_and_enrollment_share_customer(self):
        fixture = payment.PaymentReservationTest
        for suffix, enrollment_first in ((4, False), (5, True)):
            phone = f"+7999111000{suffix}"
            number = f"auth-race-order-{suffix}"
            prepared, _ = fixture.snapshot_fixture(number)
            prepared["order"].update(phone=phone, customer_name="Checkout name")
            order = f"SELECT {fixture.snapshot_rpc(uuid4(), prepared)}->>'outcome'"
            enrollment = self.enroll_sql(phone, name="'Enrollment name'")
            with self.subTest(enrollment_first=enrollment_first):
                if enrollment_first:
                    self.assertEqual(self.race(enrollment, order), ("", "created"))
                else:
                    self.assertEqual(self.race(order, enrollment), ("created", ""))
                self.assertEqual(self.query(f"""
                    SELECT c.name, c.phone_verified_at IS NULL, o.customer_name,
                           o.customer_id = a.customer_id
                    FROM public.website_orders o JOIN public.customers c ON c.id = o.customer_id
                    JOIN public.customer_credentials a ON a.customer_id = c.id
                    WHERE o.order_number = '{number}' AND c.phone = '{phone}'
                """), ("Enrollment name" if enrollment_first else "Checkout name") + "|t|Checkout name|t")

    def test_session_constraints_expiration_and_revocation(self):
        phone = "+79991110006"
        self.query(SERVICE + self.enroll_sql(phone))
        customer_id = self.credential(phone).split("|")[0]
        token = "decode(repeat('ab', 32), 'hex')"
        insert = "INSERT INTO public.customer_sessions (token_hash, customer_id, expires_at) VALUES"
        with self.assertRaisesRegex(RuntimeError, "customer_sessions_token_hash_length_check"):
            self.query(SERVICE + f"{insert} (decode('ab', 'hex'), '{customer_id}', now())")
        with self.assertRaisesRegex(RuntimeError, "customer_sessions_customer_id_fkey"):
            self.query(SERVICE + f"{insert} ({token}, '{uuid4()}', now())")
        self.query(SERVICE + f"{insert} ({token}, '{customer_id}', now() - interval '1 second')")
        with self.assertRaisesRegex(RuntimeError, "customer_sessions_pkey"):
            self.query(SERVICE + f"{insert} ({token}, '{customer_id}', now())")
        active = "WHERE expires_at > now() AND revoked_at IS NULL"
        self.assertEqual(self.query(SERVICE + f"SELECT customer_id FROM public.customer_sessions {active}"), "")
        renew = f"""
            UPDATE public.customer_sessions SET expires_at = now() + interval '90 days'
            {active} AND token_hash = {token} RETURNING customer_id
        """
        self.assertEqual(self.query(SERVICE + renew), "")
        active_token = "decode(repeat('ac', 32), 'hex')"
        self.query(SERVICE + f"{insert} ({active_token}, '{customer_id}', now() + interval '1 day')")
        self.assertEqual(self.query(SERVICE + renew.replace(token, active_token)), customer_id)
        self.query(SERVICE + f"UPDATE public.customer_sessions SET revoked_at = now() WHERE token_hash = {active_token}")
        self.assertEqual(self.query(SERVICE + renew.replace(token, active_token)), "")
        self.assertEqual(self.query(SERVICE + f"SELECT customer_id FROM public.customer_sessions {active}"), "")

    def test_rate_limit_buckets_reset_without_extending_denial(self):
        phone_key, ip_key = "11" * 32, "12" * 32
        call = SERVICE + self.consume_sql(phone_key)
        row = f"SELECT to_jsonb(b) FROM public.customer_auth_rate_limits b WHERE bucket_key = decode('{phone_key}', 'hex')"
        self.assertEqual(self.query(call), "t")
        self.assertEqual(self.query(call), "t")
        before = self.query(row)
        self.assertEqual(self.query(call), "f")
        self.assertEqual(self.query(row), before)
        self.assertEqual(self.query(SERVICE + self.consume_sql(ip_key)), "t")
        self.query(f"""
            UPDATE public.customer_auth_rate_limits SET expires_at = now() - interval '1 second'
            WHERE bucket_key = decode('{phone_key}', 'hex')
        """)
        self.assertEqual(self.query(call), "t")
        self.assertEqual(self.query(f"""
            SELECT attempts, expires_at > now(), expires_at <= now() + interval '60 seconds'
            FROM public.customer_auth_rate_limits WHERE bucket_key = decode('{phone_key}', 'hex')
        """), "1|t|t")
        for key, limit, window in (("ff", 1, 60), (phone_key, 0, 60), (phone_key, 1, 3601)):
            with self.assertRaisesRegex(RuntimeError, "Invalid authentication rate limit arguments"):
                self.query(SERVICE + self.consume_sql(key, limit, window))
        with self.assertRaisesRegex(RuntimeError, "customer_auth_rate_limits_attempts_check"):
            self.query(SERVICE + """
                INSERT INTO public.customer_auth_rate_limits VALUES (decode(repeat('00', 32), 'hex'), 0, now())
            """)

    def test_concurrent_rate_limit_consumption(self):
        key = "13" * 32
        consume = self.consume_sql(key, limit=1)
        self.assertEqual(self.race(consume, consume), ("t", "f"))
        self.assertEqual(self.query(f"""
            SELECT attempts FROM public.customer_auth_rate_limits WHERE bucket_key = decode('{key}', 'hex')
        """), "1")


if __name__ == "__main__":
    unittest.main(verbosity=2)
