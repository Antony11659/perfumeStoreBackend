BEGIN;

CREATE TABLE public.website_telegram_notifications (
  order_id bigint PRIMARY KEY REFERENCES public.website_orders(id) ON DELETE CASCADE,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sending', 'sent', 'blocked')),
  message_id bigint,
  chat_id text,
  posting_number text,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  lease_token uuid,
  lease_until timestamptz,
  failure_reason text,
  CHECK ((message_id IS NULL) = (chat_id IS NULL)),
  CHECK (state <> 'sent' OR message_id IS NOT NULL),
  CHECK ((lease_token IS NULL) = (lease_until IS NULL))
);

CREATE INDEX website_telegram_notifications_poll_idx
  ON public.website_telegram_notifications (next_attempt_at, order_id)
  WHERE state IN ('pending', 'sent') AND posting_number IS NULL;

ALTER TABLE public.website_telegram_notifications ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.website_telegram_notifications FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON public.website_telegram_notifications TO service_role;

CREATE FUNCTION public.enqueue_website_telegram_notification_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.website_telegram_notifications (order_id)
  VALUES (NEW.id) ON CONFLICT (order_id) DO NOTHING;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.enqueue_website_telegram_notification_v1()
  FROM PUBLIC, anon, authenticated;

CREATE TRIGGER enqueue_website_telegram_notification_v1
  AFTER UPDATE OF status, payment_state ON public.website_orders
  FOR EACH ROW WHEN (
    NEW.status = 'paid' AND NEW.payment_state = 'confirmed'
    AND (OLD.status IS DISTINCT FROM 'paid' OR OLD.payment_state IS DISTINCT FROM 'confirmed')
  )
  EXECUTE FUNCTION public.enqueue_website_telegram_notification_v1();

CREATE FUNCTION public.claim_website_telegram_notification_v1(p_lease_token uuid)
RETURNS TABLE (
  order_id text, message_id bigint, chat_id text, attempts integer, posting_number text
)
LANGUAGE sql SECURITY INVOKER SET search_path = ''
AS $$
  WITH candidate AS (
    SELECT n.order_id, d.external_posting_number
    FROM public.website_telegram_notifications AS n
    JOIN public.website_orders AS o ON o.id = n.order_id
    LEFT JOIN public.website_order_deliveries AS d
      ON d.order_id = n.order_id AND d.provider = 'ozon' AND d.creation_state = 'created'
      AND btrim(d.external_posting_number) <> ''
    WHERE o.status = 'paid' AND o.payment_state = 'confirmed'
      AND n.posting_number IS NULL
      AND (n.state = 'pending' OR (n.state = 'sent' AND d.external_posting_number IS NOT NULL))
      AND n.next_attempt_at <= now() AND (n.lease_until IS NULL OR n.lease_until <= now())
    ORDER BY n.next_attempt_at, n.order_id
    LIMIT 1
    FOR UPDATE OF n SKIP LOCKED
  )
  UPDATE public.website_telegram_notifications AS n
  SET lease_token = p_lease_token, lease_until = now() + interval '2 minutes',
      attempts = n.attempts + 1
  FROM candidate AS c
  WHERE n.order_id = c.order_id AND p_lease_token IS NOT NULL
  RETURNING n.order_id::text, n.message_id, n.chat_id, n.attempts, c.external_posting_number;
$$;

REVOKE ALL ON FUNCTION public.claim_website_telegram_notification_v1(uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.claim_website_telegram_notification_v1(uuid) TO service_role;

COMMIT;
