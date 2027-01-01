import base64
from datetime import timedelta
from io import BytesIO
from unittest.mock import Mock, patch

from django.test import TestCase, override_settings
from django.utils import timezone
from PIL import Image

from payments.models import OnlinePaymentAttempt, PayMongoWebhookEvent, Payment
from payments.services import qrph
from payments.services.fulfillment import CheckoutError, process_cash
from payments.services.paymongo import PayMongoClient, ProviderError
from payments.tests import CONFIG, Fixtures


@override_settings(**CONFIG, PAYMONGO_CARD_ENABLED=True)
class CardCheckoutTests(Fixtures, TestCase):
    def card_attempt(self, **changes):
        return qrph.create_attempt(self.staff, self.data(**changes), 'Card')

    def card_provider(self, attempt):
        intent_id = 'pi_' + attempt.pk.hex
        session_id = 'cs_' + attempt.pk.hex
        payment = {'id': 'pay_' + attempt.pk.hex, 'type': 'payment', 'attributes': {
            'amount': attempt.amount_centavos, 'currency': 'PHP', 'status': 'paid',
            'livemode': attempt.mode == 'live', 'payment_intent_id': intent_id,
            'source': {'type': 'card'},
        }}
        session = {'id': session_id, 'type': 'checkout_session', 'attributes': {
            'livemode': attempt.mode == 'live', 'reference_number': str(attempt.pk),
            'payment_method_types': ['card'], 'status': 'active', 'payments': [],
            'payment_intent': None, 'checkout_url': 'https://checkout.paymongo.com/' + session_id + '#test',
        }}
        client = Mock(spec=PayMongoClient)
        client.create_card_session.return_value = session
        client.retrieve_checkout_session.return_value = session
        client.retrieve_payment.return_value = payment
        return client, session, payment

    def ready_card(self, attempt=None):
        attempt = attempt or self.card_attempt()
        client, session, payment = self.card_provider(attempt)
        qrph.process_attempt(attempt.pk, client=client)
        attempt.refresh_from_db()
        self.assertEqual(attempt.status, 'ready')
        return attempt, client, session, payment

    def mark_paid(self, session, payment):
        session['attributes'].update(
            payments=[payment], payment_intent={'id': payment['attributes']['payment_intent_id'],
                                               'attributes': {'status': 'succeeded'}},
        )

    def test_staff_starts_checkout_at_trusted_price_and_receives_png(self):
        page = self.client.get('/payments/')
        self.assertContains(page, '<option value="Card">Card</option>', html=True)
        self.assertContains(page, 'Visa, Mastercard, and Maya virtual cards.')
        data = self.data(payment_method='Card', amount='1')
        result = self.client.post('/payments/card/attempts/', data)
        self.assertEqual(result.status_code, 202)
        attempt = OnlinePaymentAttempt.objects.get()
        self.assertEqual(attempt.amount_centavos, 50000)
        self.assertEqual(self.client.post('/payments/card/attempts/', data).json()['attempt']['id'], str(attempt.pk))
        self.assertEqual(self.client.post('/payments/qrph/attempts/', data).status_code, 409)
        attempt, _, session, _ = self.ready_card(attempt)
        self.assertEqual(attempt.checkout_session_id, session['id'])
        response = self.client.get('/payments/qrph/current/')
        card = response.json()['attempt']
        self.assertEqual(card['payment_method'], 'Card')
        self.assertFalse(card['card_retry_available'])
        with Image.open(BytesIO(base64.b64decode(card['qr_image'].split(',', 1)[1]))) as image:
            self.assertEqual(image.format, 'PNG')
            self.assertEqual(image.width, image.height)
        self.assertIn('no-store', response['Cache-Control'])
        self.assertNotIn('test_url', card)
        self.assertFalse(Payment.objects.exists())

    def test_feature_flag_disables_new_card_checkouts(self):
        with override_settings(PAYMONGO_CARD_ENABLED=False):
            self.assertNotContains(self.client.get('/payments/'), 'cardMethodHelp')
            self.assertEqual(self.client.post('/payments/card/attempts/', self.data()).status_code, 503)
        self.assertFalse(OnlinePaymentAttempt.objects.exists())

    def test_card_endpoint_requires_staff_login(self):
        self.client.logout()
        response = self.client.post('/payments/card/attempts/', self.data())
        self.assertEqual(response.status_code, 401)
        self.assertFalse(OnlinePaymentAttempt.objects.exists())

    def test_hosted_session_posts_card_only_without_customer_identity(self):
        attempt = self.card_attempt()
        client = PayMongoClient(attempt.mode)
        with patch.object(client, '_request') as send:
            client.create_card_session(attempt)
        (method, path, attrs), options = send.call_args
        self.assertEqual((method, path, options), ('POST', 'checkout_sessions', {'version': 2}))
        self.assertEqual(attrs['payment_method_types'], ['card'])
        self.assertEqual(attrs['reference_number'], str(attempt.pk))
        self.assertEqual(attrs['line_items'][0]['amount'], 50000)
        self.assertNotIn('billing', attrs)
        self.assertFalse(attrs['pass_on_fees'])

    def test_signed_session_notification_records_one_payment_and_one_renewal(self):
        attempt, client, session, payment = self.ready_card()
        self.mark_paid(session, payment)
        payment['attributes']['billing'] = {'name': 'Provider billing identity'}
        payload = self.event(attempt, payment=session, event_type='checkout_session.payment.paid')
        body, signature = self.signed(payload)
        url = '/payments/webhooks/paymongo/live/'
        self.assertEqual(self.client.post(url, body, content_type='application/json',
                                         HTTP_PAYMONGO_SIGNATURE='bad-signature').status_code, 400)
        for _ in range(2):
            self.assertEqual(self.client.post(url, body, content_type='application/json',
                                             HTTP_PAYMONGO_SIGNATURE=signature).status_code, 200)
        event = PayMongoWebhookEvent.objects.get()
        self.assertNotIn('Provider billing identity', str(event.payload))
        self.assertFalse(Payment.objects.exists())
        qrph.worker_tick(client=client)
        qrph.process_attempt(attempt.pk, client=client)
        attempt.refresh_from_db()
        self.member.refresh_from_db()
        self.assertEqual(attempt.status, 'completed')
        self.assertEqual(attempt.qr_image, '')
        self.assertEqual(self.member.end_date, timezone.localdate() + timedelta(days=30))
        receipt = Payment.objects.get()
        self.assertEqual(receipt.payment_method, 'Card')
        self.assertEqual(receipt.reference_number, payment['id'])
        self.assertContains(self.client.get('/payments/transactions/?payment_method=Card'), payment['id'])

    def test_missed_notification_reconciles_walkin_checkout(self):
        attempt, client, session, payment = self.ready_card(self.card_attempt(member_id='GYMMSGUEST', guest_name='Guest'))
        self.mark_paid(session, payment)
        qrph.reconcile_attempt(attempt.pk, client=client)
        receipt = Payment.objects.get()
        self.assertIsNone(receipt.member_id)
        self.assertEqual(receipt.stored_member_id, 'GYMMSGUEST')

    @override_settings(PAYMONGO_MODE='test', PAYMONGO_SECRET_KEY='sk_test_fixture_only')
    def test_test_card_returns_checkout_link_without_generating_or_exposing_qr(self):
        with patch('payments.services.card._qr_image') as make_qr:
            attempt, client, session, _ = self.ready_card()
            qrph.reconcile_attempt(attempt.pk, client=client)
            make_qr.assert_not_called()
        self.assertEqual(attempt.qr_image, '')
        self.assertNotIn('Scan', attempt.message)
        attempt.qr_image = 'data:image/png;base64,b2xk'
        attempt.save(update_fields=['qr_image'])
        payload = self.client.get('/payments/qrph/current/').json()['attempt']
        self.assertEqual(payload['qr_image'], '')
        self.assertEqual(payload['test_url'], session['attributes']['checkout_url'])

    def test_test_checkout_completes_without_receipt_or_member_extension(self):
        with override_settings(PAYMONGO_MODE='test', PAYMONGO_SECRET_KEY='sk_test_fixture_only'):
            attempt, client, session, payment = self.ready_card()
        self.mark_paid(session, payment)
        qrph.process_attempt(attempt.pk, client=client)
        attempt.refresh_from_db()
        self.member.refresh_from_db()
        self.assertEqual(attempt.status, 'completed')
        self.assertFalse(self.member.is_active)
        self.assertFalse(Payment.objects.exists())

    def test_cancellation_blocks_replacement_until_provider_confirms_expiry(self):
        attempt, client, session, _ = self.ready_card()
        result = self.client.post(f'/payments/qrph/attempts/{attempt.pk}/cancel/').json()['attempt']
        self.assertEqual(result['status'], 'cancel_requested')
        self.assertTrue(result['blocks_checkout'])
        self.assertEqual(result['qr_image'], '')
        with self.assertRaises(CheckoutError):
            process_cash(self.other, self.data())

        client.expire_checkout_session.side_effect = ProviderError(uncertain=True)
        qrph.process_attempt(attempt.pk, client=client)
        attempt.refresh_from_db()
        self.assertTrue(attempt.blocks_checkout)
        session['attributes']['status'] = 'expired'
        qrph.process_attempt(attempt.pk, client=client)
        attempt.refresh_from_db()
        self.assertEqual(attempt.status, 'cancelled')
        self.assertFalse(attempt.blocks_checkout)
        self.assertIsNotNone(process_cash(self.staff, self.data())[0])

    def test_paid_checkout_wins_expiry_race(self):
        attempt, client, session, payment = self.ready_card()
        qrph.request_cancel(attempt.pk)

        def lose_race(_session_id):
            self.mark_paid(session, payment)
            raise ProviderError(retryable=False)

        client.expire_checkout_session.side_effect = lose_race
        qrph.process_attempt(attempt.pk, client=client)
        attempt.refresh_from_db()
        self.assertEqual(attempt.status, 'completed')
        self.assertFalse(attempt.review_required)
        self.assertIsNotNone(attempt.new_end_date)

    def test_processing_payment_keeps_slot_and_is_not_expired(self):
        attempt, client, session, payment = self.ready_card()
        session['attributes']['payment_intent'] = {
            'id': payment['attributes']['payment_intent_id'], 'attributes': {'status': 'processing'},
        }
        qrph.request_cancel(attempt.pk)
        qrph.process_attempt(attempt.pk, client=client)
        attempt.refresh_from_db()
        self.assertTrue(attempt.blocks_checkout)
        client.expire_checkout_session.assert_not_called()

    def test_decline_allows_retry_on_same_checkout(self):
        attempt, client, session, payment = self.ready_card()
        session['attributes']['payment_intent'] = {
            'id': payment['attributes']['payment_intent_id'],
            'attributes': {'status': 'awaiting_payment_method', 'last_payment_error': {'code': 'card_declined'}},
        }
        qrph.process_attempt(attempt.pk, client=client)
        attempt.refresh_from_db()
        self.assertEqual(attempt.status, 'ready')
        self.assertTrue(qrph.serialize_attempt(attempt)['card_retry_available'])
        self.assertIn('Retry on the PayMongo page', attempt.message)
        client.create_card_session.assert_called_once()
        self.assertFalse(Payment.objects.exists())

    def test_mismatched_receipt_requires_owner_review(self):
        attempt, client, session, payment = self.ready_card()
        self.mark_paid(session, payment)
        payment['attributes']['source'] = {'type': 'qrph'}
        qrph.process_attempt(attempt.pk, client=client)
        attempt.refresh_from_db()
        self.assertTrue(attempt.review_required)
        self.assertFalse(Payment.objects.exists())
