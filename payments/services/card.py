"""Front desk card payments through PayMongo Hosted Checkout."""

import base64
from datetime import timedelta
from io import BytesIO
from urllib.parse import urlsplit

import qrcode
from django.utils import timezone

from payments.models import OnlinePaymentAttempt
from .paymongo import PayMongoClient, ProviderError
from .qrph import CARD_RETRY_MESSAGE, _check_mode, _claim, _handle_provider_error, _mutation, _release, _review, _save, _settle


def _session_attrs(session, attempt):
    attrs = _check_mode(session, attempt, 'checkout_session')
    session_id = session.get('id')
    if (not isinstance(session_id, str) or len(session_id) > 100
            or not PayMongoClient._id(session_id).startswith('cs_')
            or (attempt.checkout_session_id and session_id != attempt.checkout_session_id)
            or attrs.get('reference_number') != str(attempt.pk)
            or attrs.get('payment_method_types') != ['card']):
        raise ProviderError('PayMongo session does not match the card checkout.', retryable=False)
    return attrs


def _checkout_url(value):
    if isinstance(value, str) and len(value) <= 2000:
        url = urlsplit(value)
        if url.scheme == 'https' and url.netloc == 'checkout.paymongo.com' and url.path.startswith('/'):
            return value
    raise ProviderError('PayMongo returned an invalid card checkout URL.', retryable=False)


def _qr_image(url):
    image = BytesIO()
    qrcode.make(url).save(image, format='PNG')
    return 'data:image/png;base64,' + base64.b64encode(image.getvalue()).decode('ascii')


def _apply_session(attempt, attrs, client, *, paid_event=False):
    """Apply a verified provider read. Return true for a paid or safely closed session."""
    payments = attrs.get('payments') or []
    if not isinstance(payments, list) or any(
        not isinstance(p, dict) or not isinstance(p.get('attributes'), dict) for p in payments
    ):
        raise ProviderError('Malformed checkout receipts.', retryable=False)
    paid = [p for p in payments if p['attributes'].get('status') == 'paid']
    intent = attrs.get('payment_intent') or {}
    intent_status = _intent_attrs(attrs).get('status')
    if len(paid) > 1:
        raise ProviderError('Multiple paid card receipts require owner review.', retryable=False)
    if paid:
        payment_id = PayMongoClient._id(paid[0].get('id'))
        intent_id = PayMongoClient._id(intent.get('id'))
        if (not payment_id.startswith('pay_') or not intent_id.startswith('pi_')
                or paid[0]['attributes'].get('payment_intent_id') != intent_id
                or (attempt.payment_intent_id and attempt.payment_intent_id != intent_id)):
            raise ProviderError('Card receipt does not belong to the checkout session.', retryable=False)
        _save(attempt, payment_intent_id=intent_id)
        _settle(attempt, client.retrieve_payment(payment_id), expected_payment_id=payment_id)
        return True
    if paid_event:
        raise ProviderError('The reported card payment could not be confirmed yet.')
    if intent_status == 'succeeded':
        raise ProviderError('Waiting for the card receipt.')
    if intent_status == 'processing':
        _save(attempt, status='processing', message='The bank is confirming this card payment.')
        return False
    if attrs.get('status') == 'expired':
        _save(attempt, status='expired' if attempt.cancel_reason == 'expiry' else 'cancelled',
              message='PayMongo closed this checkout. You can start a new payment.')
        return True
    if attrs.get('status') not in ('active', 'completed'):
        raise ProviderError('Unknown PayMongo checkout status.', retryable=False)
    if attrs.get('status') == 'completed':
        raise ProviderError('Waiting for the card receipt.')
    return False


def _intent_attrs(session_attrs):
    return ((session_attrs.get('payment_intent') or {}).get('attributes') or {})


def process_card_attempt(attempt, client, *, paid_event=False):
    if attempt.status == 'completed':
        return
    if attempt.checkout_session_id:
        session = client.retrieve_checkout_session(attempt.checkout_session_id)
    else:
        if attempt.pending_operation:
            # No URL can have been shown without a saved session ID.
            _save(attempt, status='failed', message='Card checkout was interrupted before the QR code was shared.')
            return
        if attempt.status == 'cancel_requested':
            _save(attempt, status='cancelled', message='Card checkout cancelled before a payment link was created.')
            return
        if attempt.status != 'preparing':
            return
        session = _mutation(attempt, 'create_card_session', lambda: client.create_card_session(attempt))
        _session_attrs(session, attempt)
        _save(attempt, checkout_session_id=session['id'], pending_operation='',
              expires_at=timezone.now() + timedelta(minutes=15))

    attrs = _session_attrs(session, attempt)
    if _apply_session(attempt, attrs, client, paid_event=paid_event):
        return

    # Cancellation can be requested while a provider read or create is in flight.
    latest = OnlinePaymentAttempt.objects.get(pk=attempt.pk)
    attempt.status, attempt.cancel_reason = latest.status, latest.cancel_reason
    if attempt.status != 'cancel_requested' and attempt.expires_at and attempt.expires_at <= timezone.now():
        _save(attempt, status='cancel_requested', cancel_reason='expiry',
              message='Closing the expired checkout. Wait for PayMongo to confirm.')
    intent_attrs = _intent_attrs(attrs)
    intent_status = intent_attrs.get('status')
    if attempt.status == 'cancel_requested':
        if intent_status == 'processing':
            _save(attempt, message='The bank is still confirming this payment. Wait before collecting again.')
            return
        # The provider may reject expiry if a payment starts after the GET.
        try:
            _mutation(attempt, 'expire_card_session', lambda: client.expire_checkout_session(attempt.checkout_session_id))
        except ProviderError:
            # Re-read below. A rejection or timeout can race with payment or expiry.
            pass
        latest_session = client.retrieve_checkout_session(attempt.checkout_session_id)
        if not _apply_session(attempt, _session_attrs(latest_session, attempt), client):
            raise ProviderError('PayMongo has not closed the card checkout yet.')
        return
    if intent_status == 'processing':
        return

    if attempt.review_required:
        return
    if attempt.mode == 'test':
        if not attempt.test_url or attempt.qr_image:
            _save(attempt, qr_image='', test_url=_checkout_url(attrs.get('checkout_url')))
        message = 'Open test card checkout and use a PayMongo test card.'
    else:
        if not attempt.qr_image:
            _save(attempt, qr_image=_qr_image(_checkout_url(attrs.get('checkout_url'))))
        message = 'Scan with the phone camera to open PayMongo and pay by card.'
    if intent_status == 'awaiting_payment_method' and intent_attrs.get('last_payment_error'):
        message = CARD_RETRY_MESSAGE
    _save(attempt, status='ready', message=message, retry_count=0)


def handle_card_error(attempt, exc):
    if not attempt.checkout_session_id:
        _save(attempt, status='failed', message='Could not prepare card checkout. No payment QR code was shared.')
    elif not exc.retryable:
        _review(attempt, 'Card payment details could not be verified. Ask an Owner to review this checkout.')
    elif attempt.status == 'cancel_requested':
        _save(attempt, message='Card checkout is still closing. Checking PayMongo before you can collect again.')
    else:
        _save(attempt, message='Waiting for PayMongo confirmation. Please do not collect another payment.')


def process_card_webhook(mode, session_id, client=None):
    attempt_id = OnlinePaymentAttempt.objects.filter(
        mode=mode, payment_method='Card', checkout_session_id=session_id,
    ).values_list('pk', flat=True).first()
    if not attempt_id:
        # This webhook can also receive sessions created outside GyMMS.
        return
    attempt = _claim(OnlinePaymentAttempt, attempt_id)
    if not attempt:
        raise ProviderError('Card checkout is already being verified.')
    try:
        process_card_attempt(attempt, client or PayMongoClient(mode), paid_event=True)
    except ProviderError as exc:
        _handle_provider_error(attempt, exc)
        raise
    finally:
        _release(attempt)
