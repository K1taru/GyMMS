/* The server owns payment state. Storage contains only a user-scoped attempt UUID and display preference. */
document.addEventListener('DOMContentLoaded', () => {
    'use strict';
    const root = document.getElementById('gymqr-widget');
    if (!root) return;
    const el = id => document.getElementById(`gymqr-${id}`);
    const prefix = `gymms:qrph:${root.dataset.userId}:`;
    const read = key => { try { return localStorage.getItem(prefix + key); } catch (_) { return null; } };
    const save = (key, value) => { try { value === null ? localStorage.removeItem(prefix + key) : localStorage.setItem(prefix + key, value); } catch (_) { /* Storage is optional. */ } };
    const uuid = value => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value || '');
    const blocksCheckout = a => !!a && (a.blocks_checkout ?? a.is_unresolved);
    const isCard = a => a?.payment_method === 'Card';
    let attempt = null, busy = false, starting = false, minimized = read('minimized') === 'true';
    let preparingCard = false, testQR = null;
    let returnFocus = null, previousOverflow = '', noticeTimer, terminalAnnounced = null, generation = 0;
    let inertElements = [], serverOffset = 0;
    let closeTimer, resultTimer, resultKey = null, resultDeadline = 0, visualKey = null, imageKey = null, localResult = false;
    const reducedMotion = () => window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const canAutoClose = a => a && !isCard(a) && !a.is_unresolved && !a.review_required && ['completed', 'failed'].includes(a.status);
    const setText = (id, value) => {
        if (el(id).textContent !== value) el(id).textContent = value;
    };
    const hasPngCode = a => /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(a.qr_image || '');
    function syncMethod() {
        const card = attempt ? isCard(attempt) : preparingCard;
        root.dataset.method = card ? 'card' : '';
        return card;
    }
    function restoreFocus(card) {
        if (!card) {
            if (returnFocus && returnFocus.isConnected) returnFocus.focus();
            return;
        }
        const targets = [returnFocus, el('floating'), document.getElementById('submitBtn'), document.getElementById('payment_method')];
        const target = targets.find(node => node?.isConnected && node !== document.body && !node.hidden
            && !node.disabled && !node.closest?.('[hidden], [inert]'));
        target?.focus();
    }
    function resetResult() {
        clearTimeout(resultTimer); resultKey = null; resultDeadline = 0;
        el('autoclose').hidden = true;
    }
    function scheduleResult(a) {
        if (!canAutoClose(a)) { resetResult(); return; }
        const key = `${a.id || generation}:${a.status}`;
        if (resultKey === key) return;
        resetResult(); resultKey = key; resultDeadline = Date.now() + 5000;
        el('autoclose').hidden = false;
        if (el('autoclose').getAnimations) el('autoclose').getAnimations({subtree:true}).forEach(animation => { animation.currentTime = 0; });
        el('close-label').textContent = 'Closing in 5 seconds';
        resultTimer = setTimeout(() => { if (resultKey === key) clearAttempt(); }, 5000);
    }
    const labels = {preparing:'Preparing QR', ready:'QR Ph ready', processing:'Confirming payment', cancel_requested:'Cancelling payment', needs_review:'Owner help required', completed:'Payment completed', cancelled:'Payment cancelled', expired:'QR expired', failed:'Payment failed'};
    function notice(message) { el('notice').textContent = message; clearTimeout(noticeTimer); noticeTimer = setTimeout(() => { el('notice').textContent = ''; }, 8000); }
    function open() {
        syncMethod();
        clearTimeout(closeTimer); el('overlay').dataset.closing = 'false';
        minimized = false; save('minimized', 'false');
        if (el('overlay').hidden) { returnFocus = document.activeElement; previousOverflow = document.body.style.overflow; document.body.style.overflow = 'hidden';
            inertElements = [...document.body.children].filter(node => node !== root && !node.contains(root) && !['SCRIPT','STYLE','LINK'].includes(node.tagName)).map(node => [node, node.inert]);
            inertElements.forEach(([node]) => { node.inert = true; });
        }
        el('overlay').hidden = false; el('floating').hidden = true; el('minimize').focus();
    }
    function minimize() {
        hideTestQR();
        const card = root.dataset.method === 'card';
        minimized = true; save('minimized', 'true');
        if (!el('overlay').hidden && el('overlay').dataset.closing !== 'true') {
            el('overlay').dataset.closing = 'true';
            const finish = () => {
                el('overlay').hidden = true; el('overlay').dataset.closing = 'false';
                document.body.style.overflow = previousOverflow;
                inertElements.forEach(([node, previous]) => { node.inert = previous; }); inertElements = [];
                render();
                restoreFocus(card);
            };
            if (card || reducedMotion()) finish(); else closeTimer = setTimeout(finish, 180);
        }
        el('floating').hidden = !attempt && !starting;
    }
    function clearAttempt() {
        const restoreCardFocus = root.dataset.method === 'card' && el('overlay').hidden && document.activeElement === el('floating');
        generation++;
        resetResult(); localResult = false;
        attempt = null; save('attempt', null);
        el('image-area').replaceChildren(); imageKey = null;
        minimize(); preparingCard = false; render();
        if (restoreCardFocus) restoreFocus(true);
    }
    function csrf() { const field = document.querySelector('[name=csrfmiddlewaretoken]'); return field ? field.value : decodeURIComponent((document.cookie.match(/(?:^|; )csrftoken=([^;]*)/) || [,''])[1]); }
    async function request(url, options = {}) {
        const response = await fetch(url, {credentials:'same-origin', ...options});
        const data = await response.json();
        if (!response.ok || !data.success) { const error = new Error(data.message || data.error || 'Unable to update payment.'); error.attempt = data.attempt; error.status = response.status; throw error; }
        return data;
    }
    function safeProviderURL(value) {
        try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password && (url.hostname === 'paymongo.com' || url.hostname.endsWith('.paymongo.com')) ? url.href : null; } catch (_) { return null; }
    }
    function titleFor(a) {
        if (a.status === 'completed' && a.review_required) return 'Payment received — Owner review required';
        if (a.status === 'completed' && a.test_mode && !a.payment) return 'Test simulation completed';
        if (!isCard(a) && a.test_mode && a.status === 'ready') return 'QR Ph test mode';
        if (isCard(a)) {
            if (a.status === 'ready' && a.card_retry_available) return 'Card payment unsuccessful';
            const cardLabels = {preparing: 'Preparing card checkout', ready: 'Card checkout ready', expired: 'Card checkout expired'};
            if (cardLabels[a.status]) return cardLabels[a.status];
        }
        return labels[a.status] || 'QR Ph payment';
    }
    function hideTestQR() {
        if (!testQR) return;
        testQR.image.hidden = true;
        testQR.button.ariaExpanded = 'false';
        testQR.button.textContent = 'Show test QR';
    }
    function renderTestQR(a) {
        const box = document.createElement('div');
        box.className = 'gymqr-test gymqr-test-warning';
        const warning = document.createElement('p');
        warning.id = 'gymqr-test-warning';
        warning.textContent = 'Do not pay this test QR. Your wallet can send real money, but GyMMS won’t issue a receipt or activate membership.';
        box.append(warning);
        const simulator = safeProviderURL(a.test_url);
        if (simulator) {
            const link = document.createElement('a');
            link.href = simulator;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.textContent = 'Open test payment simulator';
            box.append(link);
        }
        if (hasPngCode(a) && !a.review_required) {
            const button = document.createElement('button');
            button.type = 'button';
            button.setAttribute('aria-describedby', warning.id);
            const image = document.createElement('img');
            image.alt = 'PayMongo test QR Ph code. Do not pay with a wallet.';
            testQR = {button, image};
            hideTestQR();
            button.addEventListener('click', () => {
                updateCountdown();
                if (button.disabled || !image.hidden) return hideTestQR();
                image.src = a.qr_image;
                image.hidden = false;
                button.ariaExpanded = 'true';
                button.textContent = 'Hide test QR';
            });
            box.append(button);
            box.append(image);
        }
        el('image-area').append(box);
    }
    function updateCountdown() {
        if (resultDeadline) el('close-label').textContent = `Closing in ${Math.max(1, Math.ceil((resultDeadline - Date.now()) / 1000))} seconds`;
        const remaining = Math.ceil((Date.parse(attempt?.expires_at) - Date.now() - serverOffset) / 1000);
        if (testQR) {
            testQR.button.disabled = !blocksCheckout(attempt) || !(remaining > 0);
            if (testQR.button.disabled) hideTestQR();
        }
        if (!blocksCheckout(attempt) || !attempt.expires_at) { el('expiry').textContent = ''; return; }
        const subject = isCard(attempt) ? 'Checkout' : 'QR';
        if (remaining > 0) {
            const countdown = `${subject} expires in ${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')}`;
            setText('expiry', isCard(attempt) ? countdown : `${countdown}. Final status is confirmed by the provider.`);
        } else setText('expiry', `${subject} time elapsed — awaiting provider confirmation. Do not collect another payment until the status is confirmed.`);
    }
    function renderCardCode(a) {
        const area = el('image-area');
        if (a.test_mode) {
            const box = document.createElement('div');
            box.className = 'gymqr-test';
            box.textContent = 'TEST MODE. Use a PayMongo test card.';
            const safe = safeProviderURL(a.test_url);
            if (safe) {
                const link = document.createElement('a');
                link.href = safe; link.target = '_blank'; link.rel = 'noopener noreferrer';
                link.textContent = 'Open test card checkout';
                box.append(link);
            }
            area.append(box);
        }
        if (hasPngCode(a)) {
            const img = document.createElement('img');
            img.src = a.qr_image;
            img.alt = 'QR code for PayMongo card checkout';
            area.append(img);
        }
    }
    function render() {
        const a = attempt;
        // Keep the result visible throughout its exit animation.
        if (el('overlay').dataset.closing === 'true') {
            el('floating').hidden = !minimized || (!a && !starting);
            window.dispatchEvent(new CustomEvent('gymms:qr-state', {detail:a}));
            return;
        }
        const card = syncMethod();
        const state = a ? a.review_required || a.status === 'needs_review' ? 'review' : a.status : 'preparing';
        const nextVisualKey = `${a ? a.id || generation : ''}:${state}`;
        const previousHeight = !card && visualKey !== nextVisualKey && !el('overlay').hidden && el('dialog').getBoundingClientRect ? el('dialog').getBoundingClientRect().height : 0;
        el('autoclose').hidden = !canAutoClose(a);
        if (visualKey !== nextVisualKey) {
            visualKey = nextVisualKey;
            el('visual').dataset.state = state;
            el('dialog').dataset.state = state;
            if (!card && el('visual').animate && !reducedMotion()) el('visual').animate([{opacity:0, transform:'translateY(6px) scale(.92)'}, {opacity:1, transform:'translateY(0) scale(1)'}], {duration:280, easing:'cubic-bezier(.2,.8,.2,1)'});
        }
        el('dialog').dataset.result = String(!!a && ['completed', 'failed', 'needs_review'].includes(a.status));
        el('dialog').dataset.cardRetry = String(card && a?.status === 'ready' && !!a.card_retry_available);
        setText('title', a ? titleFor(a) : preparingCard ? 'Preparing card checkout' : 'Preparing QR');
        setText('summary', a ? [a.customer_name, a.plan_label, a.amount ? `${a.currency || 'PHP'} ${a.amount}` : ''].filter(Boolean).join(' · ') : '');
        let message = a?.message || (a?.status === 'ready' ? 'Scan using GCash, GoTyme, Maya, or another QR Ph app.' : 'Please wait while we prepare your payment.');
        if (a?.status === 'ready' && a.test_mode && !card) {
            message = safeProviderURL(a.test_url) ? 'Use the simulator to test without sending money.' : 'Payment simulator unavailable.';
            if (!hasPngCode(a)) message += ' Test QR unavailable.';
        }
        if (a?.status === 'needs_review') message = `${a.message || 'Payment status is uncertain.'} Ask an Owner to review this payment before trying again.`;
        if (a && a.status === 'completed' && a.test_mode && !a.payment) message = 'TEST MODE simulation complete. No payment receipt, membership extension, check-in, or revenue was recorded.';
        else if (a && a.review_required && a.status === 'completed') message = `${a.message || 'Payment was received but membership fulfillment requires review.'} Ask an Owner for help. Membership renewal is not confirmed.`;
        else if (card && a?.status === 'ready' && !hasPngCode(a)) message = 'Card checkout code unavailable. Wait for an update or cancel this checkout.';
        setText('message', message);
        const nextImageKey = JSON.stringify(a && a.status === 'ready' ? [a.id, a.payment_method, a.test_mode, a.test_url, a.qr_image, a.review_required] : null);
        if (imageKey !== nextImageKey) {
            imageKey = nextImageKey;
            testQR = null;
            el('image-area').replaceChildren();
            if (a && a.status === 'ready') {
                if (isCard(a)) {
                    renderCardCode(a);
                } else if (a.test_mode) {
                    renderTestQR(a);
                } else {
                    const safe = hasPngCode(a) ? a.qr_image : safeProviderURL(a.qr_image);
                    if (safe) { const img = document.createElement('img'); img.src = safe; img.alt = 'QR Ph payment code'; el('image-area').append(img); }
                    else el('message').textContent = 'QR image unavailable. Ask an Owner for help; do not collect a second payment.';
                }
            }
        }
        updateCountdown();
        el('cancel').hidden = !blocksCheckout(a) || a.can_cancel !== true || !!a.payment || !!a.provider_payment_id;
        el('cancel').disabled = busy || starting;
        el('dismiss').hidden = starting || blocksCheckout(a);
        setText('floating', a ? `${titleFor(a)} — ${a.customer_name || 'Customer'} — ${a.currency || 'PHP'} ${a.amount || ''}` : el('title').textContent);
        el('floating').ariaLabel = card ? `View card checkout. ${el('floating').textContent}` : null;
        el('floating').hidden = !minimized || (!a && !starting);
        if (previousHeight && el('dialog').animate && !reducedMotion()) {
            const height = el('dialog').getBoundingClientRect().height;
            if (Math.abs(height - previousHeight) > 1) el('dialog').animate([{height:`${previousHeight}px`}, {height:`${height}px`}], {duration:240, easing:'cubic-bezier(.2,.8,.2,1)'});
        }
        window.dispatchEvent(new CustomEvent('gymms:qr-state', {detail:a}));
    }
    function update(a) {
        if (!a) return;
        if (blocksCheckout(attempt) && attempt.id !== a.id && !blocksCheckout(a)) return;
        if (a.staff_cancelled_at) {
            clearAttempt();
            notice('Payment process cancelled. You can process another payment. Do not use the old QR code.');
            return;
        }
        if (!a.is_unresolved && !a.review_required && ['cancelled', 'expired'].includes(a.status)) {
            clearAttempt(); notice(titleFor(a));
            return;
        }
        const previous = attempt;
        if (a.server_time && Number.isFinite(Date.parse(a.server_time))) serverOffset = Date.parse(a.server_time) - Date.now();
        attempt = a; save('attempt', a.id);
        if (canAutoClose(a) && (!previous || previous.id !== a.id || previous.status !== a.status)) open();
        render();
        scheduleResult(a);
        if (isCard(a)) {
            if (minimized && (!previous || previous.id !== a.id || titleFor(previous) !== titleFor(a))
                && ['ready', 'completed', 'failed', 'needs_review'].includes(a.status)) notice(titleFor(a));
        } else if ((!previous || previous.status !== a.status) && ['ready','completed','needs_review'].includes(a.status)) notice(titleFor(a));
        if (a.status === 'completed' && a.payment && terminalAnnounced !== a.id) {
            terminalAnnounced = a.id;
            window.dispatchEvent(new CustomEvent('gymms:payment-completed', {detail:a}));
        }
    }
    async function refresh() {
        if (busy || starting || localResult || document.hidden) return;
        busy = true;
        const refreshGeneration = generation;
        try {
            const data = await request('/payments/qrph/current/');
            if (refreshGeneration !== generation) return;
            if (data.attempt) update(data.attempt);
            else { const id = attempt ? attempt.id : read('attempt'); if (uuid(id)) { const last = await request(`/payments/qrph/attempts/${id}/`); if (refreshGeneration === generation) update(last.attempt); } }
            if (attempt && !minimized && el('overlay').hidden) open();
        } catch (_) { if (blocksCheckout(attempt)) { el('message').textContent = 'Connection interrupted. Payment remains pending; checking again automatically.'; } }
        finally { busy = false; el('cancel').disabled = starting; }
    }
    window.GymQRPayment = {
        async start(formData) {
            if (starting || blocksCheckout(attempt)) { open(); return; }
            // Let the API serialize concurrent requests and return the account's unresolved attempt.
            preparingCard = formData.get('payment_method') === 'Card';
            const createURL = preparingCard ? '/payments/card/attempts/' : '/payments/qrph/attempts/';
            generation++; resetResult(); localResult = false; starting = true; attempt = null; open(); render();
            if (!formData.get('request_key')) formData.set('request_key', crypto.randomUUID());
            try { update((await request(createURL, {method:'POST', body:formData, headers:{'X-CSRFToken':csrf()}})).attempt); }
            catch (error) {
                if (!error.attempt && error.status === 409) { try { error.attempt = (await request('/payments/qrph/current/')).attempt; } catch (_) { /* Next poll retries restoration. */ } }
                if (error.attempt) update(error.attempt); else { el('title').textContent = preparingCard ? 'Unable to prepare card checkout' : 'Unable to prepare QR'; el('message').textContent = error.message; el('dismiss').hidden = false; notice(error.message); } }
            finally { starting = false; if (attempt) render(); el('dismiss').hidden = blocksCheckout(attempt); }
        },
        showResult({success, message, customerName = '', amount = ''}) {
            if (starting || blocksCheckout(attempt)) return false;
            generation++; resetResult(); localResult = true;
            attempt = {status:success ? 'completed' : 'failed', is_unresolved:false, message,
                customer_name:customerName, amount, currency:'PHP'};
            open(); render(); scheduleResult(attempt);
            return true;
        }, minimize, reopen:open,
        get unresolved() { return starting || blocksCheckout(attempt); }
    };
    el('minimize').addEventListener('click', minimize);
    el('floating').addEventListener('click', open);
    el('overlay').addEventListener('click', event => { if (event.target === el('overlay')) minimize(); });
    el('dialog').addEventListener('keydown', event => {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); minimize(); }
        if (event.key === 'Tab') {
            const focusable = [...el('dialog').querySelectorAll('button:not([hidden]):not(:disabled), a[href]')];
            const first = focusable[0], last = focusable[focusable.length - 1];
            if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
            else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
        }
    });
    el('dismiss').addEventListener('click', () => { if (blocksCheckout(attempt)) return; clearAttempt(); });
    el('cancel').addEventListener('click', async () => {
        if (!blocksCheckout(attempt) || attempt.can_cancel !== true || attempt.payment || attempt.provider_payment_id || busy || starting) return;
        busy = true; render();
        try { update((await request(`/payments/qrph/attempts/${attempt.id}/cancel/`, {method:'POST', headers:{'X-CSRFToken':csrf()}})).attempt); }
        catch (error) { if (error.attempt) update(error.attempt); notice(error.message + ' Cancellation was not confirmed by GyMMS. Checking again automatically.'); }
        finally { busy = false; render(); }
    });
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
    window.addEventListener('storage', event => {
        if (!event.key || !event.key.startsWith(prefix)) return;
        if (event.key === prefix + 'attempt' && event.newValue === null && attempt && !blocksCheckout(attempt)) clearAttempt();
        minimized = read('minimized') === 'true';
        if (minimized && !el('overlay').hidden) minimize();
        refresh();
    });
    setInterval(updateCountdown, 1000);
    setInterval(refresh, 3000);
    refresh();
});
