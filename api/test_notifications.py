import asyncio
import hashlib
import json
import os
import socket
import threading
import unittest
from unittest.mock import MagicMock, patch

from fastapi import HTTPException

import main


class NotificationConfigurationTests(unittest.TestCase):
    def test_smtp_configuration_requires_a_sender_and_matching_credentials(self):
        with patch.dict(os.environ, {}, clear=True):
            self.assertIsNone(main._smtp_configuration())

        with patch.dict(os.environ, {
            "SMTP_HOST": "smtp.example.com",
            "SMTP_FROM_EMAIL": "signals@example.com",
            "SMTP_USERNAME": "signals@example.com",
        }, clear=True):
            self.assertIsNone(main._smtp_configuration())

        with patch.dict(os.environ, {
            "SMTP_HOST": "smtp.example.com",
            "SMTP_FROM_EMAIL": "signals@example.com",
            "SMTP_USERNAME": "signals@example.com",
            "SMTP_PASSWORD": "app-password",
            "SMTP_PORT": "587",
        }, clear=True):
            self.assertEqual(main._smtp_configuration()["port"], 587)

    def test_push_endpoint_requires_public_https(self):
        with self.assertRaises(ValueError):
            main._validate_push_endpoint("http://push.example.com/")
        with self.assertRaises(ValueError):
            main._validate_push_endpoint("https://push.example.com:invalid/")

        private_address = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 443))]
        with patch("main.socket.getaddrinfo", return_value=private_address):
            with self.assertRaises(ValueError):
                main._validate_push_endpoint("https://push.example.com/")

        public_address = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("8.8.8.8", 443))]
        with patch("main.socket.getaddrinfo", return_value=public_address):
            main._validate_push_endpoint("https://push.example.com/")

    def test_notification_targets_only_include_approved_users_and_valid_emails(self):
        users = {
            "approved": {
                "status": "approved",
                "email": "approved@example.com",
                "pushSubscriptions": {"browser-a": {"endpoint": "https://push.example.com/"}},
            },
            "pending": {"status": "pending", "email": "pending@example.com"},
            "invalid-email": {"status": "approved", "email": "not-an-email"},
        }
        with patch("main.firebase_db.reference") as reference:
            reference.return_value.get.return_value = users
            email_targets, push_targets = main._notification_targets(object())

        self.assertEqual(email_targets, ["approved"])
        self.assertEqual(push_targets, {"approved": ["browser-a"]})

    def test_notification_targets_exclude_expired_subscriptions(self):
        now_ms = int(main.dt.datetime.now(main.dt.timezone.utc).timestamp() * 1000)
        users = {
            "active": {
                "status": "approved",
                "email": "active@example.com",
                "subscriptionPlan": "month1",
                "subscriptionExpiresAt": now_ms + 86400000,
            },
            "expired": {
                "status": "approved",
                "email": "expired@example.com",
                "subscriptionPlan": "trial7",
                "subscriptionExpiresAt": now_ms - 86400000,
            },
            "unlimited": {
                "status": "approved",
                "email": "unlimited@example.com",
                "subscriptionPlan": "unlimited",
            },
        }
        with patch("main.firebase_db.reference") as reference:
            reference.return_value.get.return_value = users
            email_targets, _ = main._notification_targets(object())

        self.assertEqual(email_targets, ["active", "unlimited"])

    def test_dispatch_is_pending_only_while_a_recipient_is_unsent(self):
        self.assertTrue(main._has_pending_notification({
            "emailRecipients": ["member"],
            "emailSent": {},
            "pushRecipients": {"member": ["browser"]},
            "pushSent": {"member": {}},
        }))
        self.assertFalse(main._has_pending_notification({
            "emailRecipients": ["member"],
            "emailSent": {"member": True},
            "pushRecipients": {"member": ["browser"]},
            "pushSent": {"member": {"browser": True}},
        }))
        self.assertFalse(main._has_pending_notification({
            "emailRecipients": [],
            "emailSent": {},
            "pushRecipients": {},
            "pushSent": {},
        }))

    def test_push_only_dispatch_does_not_queue_email_retries(self):
        with patch(
            "main._notification_targets",
            return_value=(["member"], {"member": ["browser"]}),
        ), patch("main._smtp_configuration", return_value=None):
            dispatch = main._new_notification_dispatch(object(), 123)

        self.assertEqual(dispatch["emailRecipients"], [])
        self.assertEqual(dispatch["pushRecipients"], {"member": ["browser"]})


class SignalNotificationDeliveryTests(unittest.TestCase):
    signal = {
        "direction": "buy",
        "entry_time": 1704133800,
        "entry": 2000.0,
        "stop": 1995.0,
        "setup": "M5 Sweep + BOS",
    }

    def test_smtp_email_contains_signal_details_and_colombo_time(self):
        smtp_context = MagicMock()
        smtp = smtp_context.__enter__.return_value
        environment = {
            "SMTP_HOST": "smtp.example.com",
            "SMTP_PORT": "587",
            "SMTP_USERNAME": "signals@example.com",
            "SMTP_PASSWORD": "app-password",
            "SMTP_FROM_EMAIL": "signals@example.com",
        }
        with patch.dict(os.environ, environment, clear=True), patch(
            "main.smtplib.SMTP", return_value=smtp_context
        ):
            main._send_signal_email("user@example.com", "GOLD", self.signal)

        message = smtp_context.send_message.call_args.args[0]
        self.assertEqual(message["To"], "user@example.com")
        self.assertIn("BUY signal", message["Subject"])
        self.assertIn("Time (Sri Lanka): 2024-01-02 00:00", message.get_content())
        self.assertIn("Entry: 2000.00", message.get_content())
        smtp_context.starttls.assert_called_once()

    def test_manual_trade_email_includes_manual_label_and_take_profit(self):
        smtp_context = MagicMock()
        manual_trade = {
            **self.signal,
            "source": "manual",
            "setup": "Manual Trade",
            "target": 2010.0,
        }
        with patch(
            "main._smtp_configuration",
            return_value={
                "host": "smtp.example.com",
                "port": 587,
                "sender": "signals@example.com",
                "username": "",
                "password": "",
                "use_ssl": False,
            },
        ), patch("main.smtplib.SMTP", return_value=smtp_context):
            main._send_signal_email("user@example.com", "GOLD", manual_trade)

        message = smtp_context.send_message.call_args.args[0]
        self.assertIn("manual trade", message["Subject"])
        self.assertIn("Take profit: 2010.00", message.get_content())

    def test_dispatch_sends_to_queued_approved_email_and_push_targets_once(self):
        profiles = {
            "users": {
                "member": {
                    "status": "approved",
                    "email": "member@example.com",
                    "pushSubscriptions": {
                        "browser": {
                            "endpoint": "https://push.example.com/",
                            "keys": {"p256dh": "key", "auth": "secret"},
                        }
                    },
                }
            },
            "users/member/pushSubscriptions/browser": {
                "endpoint": "https://push.example.com/",
                "keys": {"p256dh": "key", "auth": "secret"},
            },
        }

        def reference(path, app=None):
            entry = MagicMock()
            entry.get.return_value = profiles.get(path)
            return entry

        dispatch = {
            "emailRecipients": ["member"],
            "emailSent": {},
            "pushRecipients": {"member": ["browser"]},
            "pushSent": {},
        }
        with patch("main.firebase_db.reference", side_effect=reference), patch(
            "main._smtp_configuration", return_value={"host": "smtp.example.com"}
        ), patch("main._send_signal_email") as send_email, patch(
            "main._web_push_configuration_available", return_value=True
        ), patch("main._send_web_push") as send_push:
            results = main._dispatch_signal_notifications(
                object(), "GOLD", "GOLD", "1704133800_buy", self.signal, dispatch
            )

        self.assertEqual(results, {
            "email_sent": 1,
            "email_failed": 0,
            "push_sent": 1,
            "push_failed": 0,
        })
        send_email.assert_called_once_with("member@example.com", "GOLD", self.signal)
        send_push.assert_called_once_with(
            profiles["users/member/pushSubscriptions/browser"], "GOLD", self.signal
        )

    def test_admin_pushes_use_cached_subscriptions_and_send_concurrently(self):
        subscriptions = {
            "browser-a": {"endpoint": "https://push-a.example.com/"},
            "browser-b": {"endpoint": "https://push-b.example.com/"},
        }
        users = {
            "member": {
                "status": "approved",
                "email": "member@example.com",
                "pushSubscriptions": subscriptions,
            }
        }
        dispatch = {
            "emailRecipients": [],
            "emailSent": {},
            "pushRecipients": {"member": ["browser-a", "browser-b"]},
            "pushSent": {},
        }
        reference = MagicMock()
        simultaneous_pushes = threading.Barrier(2)

        def send_push(*_args):
            simultaneous_pushes.wait(timeout=2)

        with patch("main.firebase_db.reference", return_value=reference), patch(
            "main._web_push_configuration_available", return_value=True
        ), patch("main._send_web_push", side_effect=send_push):
            results = main._dispatch_signal_notifications(
                object(),
                "GOLD",
                "ADMIN_MESSAGES",
                "message-id",
                {"source": "admin_message", "text": "Update"},
                dispatch,
                users=users,
                parallel_push=True,
            )

        self.assertEqual(results["push_sent"], 2)
        reference.get.assert_not_called()

    def test_manual_trade_push_includes_manual_label_and_take_profit(self):
        manual_trade = {
            **self.signal,
            "source": "manual",
            "setup": "Manual Trade",
            "target": 2010.0,
        }
        environment = {
            "WEB_PUSH_VAPID_PRIVATE_KEY_FILE": "C:\\keys\\vapid.pem",
            "WEB_PUSH_VAPID_SUBJECT": "mailto:notifications@example.com",
        }
        with patch.dict(os.environ, environment, clear=True), patch(
            "main.Path.is_file", return_value=True
        ), patch("main._validate_push_endpoint"), patch("main.webpush") as send_push:
            main._send_web_push(
                {"endpoint": "https://push.example.com/"}, "GOLD", manual_trade
            )

        payload = json.loads(send_push.call_args.kwargs["data"])
        self.assertIn("Manual", payload["title"])
        self.assertIn("TP 2010.00", payload["body"])
        self.assertTrue(payload["tag"].startswith("manual-"))

    def test_admin_message_push_links_to_messages_and_contains_the_announcement(self):
        environment = {
            "WEB_PUSH_VAPID_PRIVATE_KEY_FILE": "C:\\keys\\vapid.pem",
            "WEB_PUSH_VAPID_SUBJECT": "mailto:notifications@example.com",
        }
        with patch.dict(os.environ, environment, clear=True), patch(
            "main.Path.is_file", return_value=True
        ), patch("main._validate_push_endpoint"), patch("main.webpush") as send_push:
            main._send_web_push(
                {"endpoint": "https://push.example.com/"},
                "GOLD",
                {
                    "source": "admin_message",
                    "message_id": "-message-id",
                    "text": "The market update is ready.",
                },
            )

        payload = json.loads(send_push.call_args.kwargs["data"])
        self.assertEqual(payload["title"], "NextGen Gold · Admin message")
        self.assertEqual(payload["body"], "The market update is ready.")
        self.assertEqual(payload["url"], "?page=messages")
        self.assertEqual(payload["tag"], "admin-message--message-id")

    def test_https_vapid_contact_urls_with_paths_sign_and_send(self):
        subject = "https://signals.example.com/contact"
        vapid_key = main.Vapid()
        vapid_key.generate_keys()
        environment = {
            "WEB_PUSH_VAPID_PRIVATE_KEY_FILE": "C:\\keys\\vapid.pem",
            "WEB_PUSH_VAPID_SUBJECT": subject,
        }
        with patch.dict(os.environ, environment, clear=True), patch(
            "main.Path.is_file", return_value=True
        ), patch("main._validate_push_endpoint"), patch(
            "main.Vapid.from_file", return_value=vapid_key
        ), patch("main.webpush") as send_push:
            main._send_web_push(
                {"endpoint": "https://push.example.com/"}, "GOLD", self.signal
            )

        self.assertIs(send_push.call_args.kwargs["vapid_private_key"], vapid_key)
        self.assertTrue(vapid_key.conf["no-strict"])
        self.assertEqual(send_push.call_args.kwargs["vapid_claims"], {"sub": subject})
        headers = vapid_key.sign({
            "sub": subject,
            "aud": "https://push.example.com",
            "exp": int(main.dt.datetime.now(main.dt.timezone.utc).timestamp()) + 3600,
        })
        self.assertIn("Authorization", headers)

    def test_vapid_subject_requires_mailto_email_or_https_url_without_credentials(self):
        self.assertTrue(main._is_valid_vapid_subject("mailto:signals@example.com"))
        self.assertTrue(main._is_valid_vapid_subject("https://signals.example.com/contact"))
        self.assertFalse(main._is_valid_vapid_subject("http://signals.example.com"))
        self.assertFalse(main._is_valid_vapid_subject("https://user@signals.example.com"))
        self.assertFalse(main._is_valid_vapid_subject("mailto:not-an-email"))


class PushSubscriptionEndpointTests(unittest.TestCase):
    payload = main.PushSubscriptionRequest(
        endpoint="https://push.example.com/subscription",
        keys={"p256dh": "public-key", "auth": "auth-secret"},
    )

    def test_subscription_is_saved_under_the_authenticated_user(self):
        subscription_ref = MagicMock()
        subscription_ref.get.return_value = None
        subscriptions_ref = MagicMock()
        subscriptions_ref.get.return_value = {}

        def reference(path, app=None):
            return {
                "users/member/pushSubscriptions/"
                + hashlib.sha256(self.payload.endpoint.encode()).hexdigest(): subscription_ref,
                "users/member/pushSubscriptions": subscriptions_ref,
            }[path]

        with patch("main.require_notification_access", return_value="member"), patch(
            "main._validate_push_endpoint"
        ), patch("main.get_signals_firebase_app", return_value=object()), patch(
            "main.firebase_db.reference", side_effect=reference
        ):
            result = main.save_push_subscription(self.payload, object())

        self.assertEqual(result, {"enabled": True})
        self.assertEqual(subscription_ref.set.call_args.args[0]["keys"]["p256dh"], "public-key")

    def test_subscription_limit_is_enforced(self):
        subscription_ref = MagicMock()
        subscription_ref.get.return_value = None
        subscriptions_ref = MagicMock()
        subscriptions_ref.get.return_value = {f"device-{index}": {} for index in range(10)}

        def reference(path, app=None):
            return subscription_ref if path.endswith(hashlib.sha256(self.payload.endpoint.encode()).hexdigest()) else subscriptions_ref

        with patch("main.require_notification_access", return_value="member"), patch(
            "main._validate_push_endpoint"
        ), patch("main.get_signals_firebase_app", return_value=object()), patch(
            "main.firebase_db.reference", side_effect=reference
        ):
            with self.assertRaises(HTTPException) as error:
                main.save_push_subscription(self.payload, object())

        self.assertEqual(error.exception.status_code, 409)

    def test_subscription_status_is_scoped_to_the_authenticated_user(self):
        subscriptions_ref = MagicMock()
        subscriptions_ref.get.return_value = {"browser-id": {"endpoint": "secret"}}
        with patch("main.require_notification_access", return_value="member"), patch(
            "main.get_signals_firebase_app", return_value=object()
        ), patch("main.firebase_db.reference", return_value=subscriptions_ref) as reference:
            result = main.get_push_subscriptions(object())

        self.assertEqual(result, {"subscription_ids": ["browser-id"]})
        self.assertEqual(reference.call_args.args[0], "users/member/pushSubscriptions")


class SignalPublishNotificationTests(unittest.TestCase):
    def test_new_signal_queues_notification_only_once(self):
        timestamp = int(main.dt.datetime.now(main.dt.timezone.utc).timestamp())
        signal = {
            "direction": "buy",
            "entry_time": timestamp,
            "entry": 2000.0,
            "stop": 1995.0,
        }
        signal_id = f"{timestamp}_buy"
        signal_ref = MagicMock()
        signal_ref.get.side_effect = [{}, {signal_id: signal}]
        dispatch_entry = MagicMock()
        dispatch_entry.get.side_effect = [
            {"emailRecipients": ["member"], "emailSent": {}, "pushRecipients": {}, "pushSent": {}},
            {"emailRecipients": ["member"], "emailSent": {"member": True}, "pushRecipients": {}, "pushSent": {}},
        ]
        dispatch_root = MagicMock()
        dispatch_root.child.return_value = dispatch_entry
        references = {
            "signals/GOLD": signal_ref,
            "notificationDispatch/GOLD": dispatch_root,
        }
        payload = main.SignalPublishRequest(symbol="GOLD", signals=[signal])

        with patch("main.get_signals_firebase_app", return_value=object()), patch(
            "main.firebase_db.reference", side_effect=lambda path, app=None: references[path]
        ), patch("main._new_notification_dispatch", return_value={
            "emailRecipients": ["member"],
            "emailSent": {},
            "pushRecipients": {},
            "pushSent": {},
        }), patch("main._dispatch_signal_notifications", return_value={
            "email_sent": 1,
            "email_failed": 0,
            "push_sent": 0,
            "push_failed": 0,
        }) as dispatch:
            first = main.publish_signals(payload, None)
            second = main.publish_signals(payload, None)

        self.assertEqual(first["new_signals"], 1)
        self.assertEqual(second["new_signals"], 0)
        dispatch.assert_called_once()


class ManualTradeNotificationTests(unittest.TestCase):
    def test_admin_notification_dispatch_uses_stored_manual_trade_and_separate_queue(self):
        trade = {
            "direction": "buy",
            "entry_time": 1704133800,
            "entry": 2000.0,
            "stop": 1995.0,
            "target": 2010.0,
            "symbol": "GOLD",
            "source": "manual",
        }
        dispatch = {
            "emailRecipients": [],
            "emailSent": {},
            "pushRecipients": {"member": ["browser"]},
            "pushSent": {"member": {"browser": True}},
        }
        trade_ref = MagicMock()
        trade_ref.get.return_value = trade
        dispatch_ref = MagicMock()
        dispatch_ref.get.side_effect = [None, dispatch]
        references = {
            "manualSignals/GOLD/manual-id": trade_ref,
            "manualNotificationDispatch/GOLD/manual-id": dispatch_ref,
        }
        notification_results = {
            "email_sent": 0,
            "email_failed": 0,
            "push_sent": 1,
            "push_failed": 0,
        }
        payload = main.ManualTradeNotificationRequest(
            symbol="GOLD", trade_id="manual-id"
        )

        with patch("main.get_signals_firebase_app", return_value=object()), patch(
            "main.firebase_db.reference",
            side_effect=lambda path, app=None: references[path],
        ), patch("main._new_notification_dispatch", return_value={
            "emailRecipients": [],
            "emailSent": {},
            "pushRecipients": {"member": ["browser"]},
            "pushSent": {},
        }) as create_dispatch, patch(
            "main._has_pending_notification", return_value=True
        ), patch(
            "main._dispatch_signal_notifications",
            return_value=notification_results,
        ) as send_notifications:
            result = main.notify_manual_trade(payload, None)

        self.assertEqual(result, {
            "notifications": notification_results,
            "push_recipients": 1,
            "push_pending": False,
        })
        create_dispatch.assert_called_once()
        dispatch_ref.set.assert_called_once()
        send_notifications.assert_called_once()
        self.assertEqual(
            send_notifications.call_args.kwargs["dispatch_collection"],
            "manualNotificationDispatch",
        )

    def test_notification_endpoint_rejects_non_manual_records(self):
        trade_ref = MagicMock()
        trade_ref.get.return_value = {"source": "engine"}
        with patch("main.get_signals_firebase_app", return_value=object()), patch(
            "main.firebase_db.reference", return_value=trade_ref
        ):
            with self.assertRaises(HTTPException) as error:
                main.notify_manual_trade(
                    main.ManualTradeNotificationRequest(
                        symbol="GOLD", trade_id="signal-id"
                    ),
                    None,
                )

        self.assertEqual(error.exception.status_code, 404)


class AdminMessageNotificationTests(unittest.TestCase):
    def test_message_notification_dispatch_is_push_only_and_deduplicated(self):
        message_id = "-message-id"
        message_ref = MagicMock()
        message_ref.get.return_value = {
            "text": "The market update is ready.",
            "createdBy": "admin",
        }
        dispatch_ref = MagicMock()
        dispatch_ref.get.side_effect = [
            None,
            {
                "emailRecipients": [],
                "emailSent": {},
                "pushRecipients": {"member": ["browser"]},
                "pushSent": {"member": {"browser": True}},
            },
        ]
        references = {
            f"adminMessages/{message_id}": message_ref,
            f"adminMessageNotificationDispatch/ADMIN_MESSAGES/{message_id}": dispatch_ref,
        }
        dispatch = {
            "emailRecipients": ["must-not-receive-email"],
            "emailSent": {},
            "pushRecipients": {"member": ["browser"]},
            "pushSent": {},
        }

        with patch("main.FIREBASE_ADMIN_UIDS", {"admin"}), patch(
            "main.firebase_db.reference",
            side_effect=lambda path, app=None: references[path],
        ), patch(
            "main._approved_notification_users",
            return_value={"member": {"email": "member@example.com"}},
        ), patch("main._new_notification_dispatch", return_value=dispatch), patch(
            "main._dispatch_signal_notifications"
        ) as send_notifications:
            completed = main._dispatch_admin_message_notification(object(), message_id)

        self.assertTrue(completed)
        self.assertEqual(dispatch["emailRecipients"], [])
        send_notifications.assert_called_once()
        self.assertEqual(
            send_notifications.call_args.args[4],
            {
                "source": "admin_message",
                "message_id": message_id,
                "text": "The market update is ready.",
            },
        )
        self.assertEqual(
            send_notifications.call_args.kwargs["dispatch_collection"],
            "adminMessageNotificationDispatch",
        )

    def test_message_notification_ignores_messages_not_created_by_an_admin(self):
        message_ref = MagicMock()
        message_ref.get.return_value = {"text": "Hello", "createdBy": "member"}
        with patch("main.FIREBASE_ADMIN_UIDS", {"admin"}), patch(
            "main.firebase_db.reference", return_value=message_ref
        ) as reference:
            completed = main._dispatch_admin_message_notification(object(), "message-id")

        self.assertTrue(completed)
        self.assertEqual(reference.call_count, 1)


class AdminMessageNotificationWorkerTests(unittest.IsolatedAsyncioTestCase):
    def test_new_admin_messages_are_requeued_if_client_queue_was_missed(self):
        admin_message_ref = MagicMock()
        admin_message_ref.get.return_value = {"createdBy": "admin"}
        non_admin_message_ref = MagicMock()
        non_admin_message_ref.get.return_value = {"createdBy": "member"}
        queue_item_ref = MagicMock()
        queue_item_ref.get.return_value = None
        queue_ref = MagicMock()
        queue_ref.child.return_value = queue_item_ref

        def reference(path, app=None):
            if path == "adminMessageNotificationQueue":
                return queue_ref
            if path == "adminMessages/admin-message":
                return admin_message_ref
            if path == "adminMessages/member-message":
                return non_admin_message_ref
            raise AssertionError(f"Unexpected Firebase path: {path}")

        with patch("main.FIREBASE_PROJECT_ID", "project"), patch(
            "main.FIREBASE_PROFILES_DATABASE_URL", "https://database.example"
        ), patch("main.FIREBASE_ADMIN_UIDS", {"admin"}), patch(
            "main.get_signals_firebase_app", return_value=object()
        ), patch("main.firebase_db.reference", side_effect=reference):
            main._queue_new_admin_message_notifications([
                "admin-message",
                "member-message",
            ])

        queue_ref.child.assert_called_once_with("admin-message")
        queued_item = queue_item_ref.set.call_args.args[0]
        self.assertEqual(queued_item["message_id"], "admin-message")
        self.assertIsInstance(queued_item["requestedAt"], int)

    async def test_queue_update_wakes_worker_without_waiting_for_poll_fallback(self):
        notification_wakeup = asyncio.Event()
        processed_twice = asyncio.Event()
        loop = asyncio.get_running_loop()
        process_count = 0

        def process_queue():
            nonlocal process_count
            process_count += 1
            if process_count == 1:
                loop.call_soon_threadsafe(notification_wakeup.set)
            elif process_count == 2:
                loop.call_soon_threadsafe(processed_twice.set)

        with patch(
            "main._process_admin_message_notification_queue",
            side_effect=process_queue,
        ):
            worker = asyncio.create_task(
                main._run_admin_message_notification_worker(notification_wakeup)
            )
            try:
                await asyncio.wait_for(processed_twice.wait(), timeout=1)
            finally:
                worker.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await worker

        self.assertEqual(process_count, 2)


class SignalSymbolKeyTests(unittest.TestCase):
    def test_mt5_hash_suffix_maps_to_a_firebase_safe_key(self):
        self.assertEqual(main.firebase_symbol_key(" gold# "), "GOLD_hash_")
        self.assertEqual(main.firebase_symbol_key("XAU.USD#"), "XAU_dot_USD_hash_")

    def test_firebase_symbol_key_still_rejects_unsupported_characters(self):
        with self.assertRaises(HTTPException):
            main.firebase_symbol_key("GOLD/US")


class Mt5SymbolResolutionTests(unittest.TestCase):
    def test_gold_alias_selects_broker_hash_symbol(self):
        mt5 = MagicMock()
        mt5.symbol_select.side_effect = [False, True]
        with patch("main.ensure_terminal"), patch("main.mt5", mt5):
            self.assertEqual(main.ensure_connection("GOLD"), "GOLD#")

        self.assertEqual(
            [call.args for call in mt5.symbol_select.call_args_list],
            [("GOLD", True), ("GOLD#", True)],
        )

    def test_unavailable_symbol_still_returns_service_unavailable(self):
        mt5 = MagicMock()
        mt5.symbol_select.return_value = False
        with patch("main.ensure_terminal"), patch("main.mt5", mt5):
            with self.assertRaises(HTTPException) as error:
                main.ensure_connection("SILVER")

        self.assertEqual(error.exception.status_code, 503)


class MarketPublishTests(unittest.TestCase):
    def test_publishes_last_trading_session_candles_for_weekend_chart(self):
        market_ref = MagicMock()
        market_ref.get.return_value = None
        candle = {
            "time": int(main.dt.datetime.now(main.dt.timezone.utc).timestamp()) - 2 * 24 * 60 * 60,
            "open": 3900.0,
            "high": 3910.0,
            "low": 3890.0,
            "close": 3905.0,
            "volume": 100,
        }
        with patch("main.get_signals_firebase_app", return_value=object()), patch(
            "main.firebase_db.reference", return_value=market_ref
        ), patch("main.fetch_bars", return_value=[candle]):
            result = main.publish_market_data(main.MarketPublishRequest(symbol="GOLD"), None)

        self.assertTrue(result["available"])
        market_ref.set.assert_called_once()
        published_candles = market_ref.set.call_args.args[0]["candles"]
        self.assertEqual(published_candles[str(candle["time"])], candle)

    def test_closed_market_returns_explicit_no_candles_status(self):
        market_ref = MagicMock()
        market_ref.get.return_value = None
        with patch("main.get_signals_firebase_app", return_value=object()), patch(
            "main.firebase_db.reference", return_value=market_ref
        ), patch("main.fetch_bars", return_value=[]):
            result = main.publish_market_data(main.MarketPublishRequest(symbol="GOLD"), None)

        self.assertFalse(result["available"])
        self.assertEqual(result["detail"], "No recent MT5 candles; the market may be closed.")
        market_ref.set.assert_not_called()


if __name__ == "__main__":
    unittest.main()
