let liveSession = null;
let pendingLiveInvite = null;
const liveElement = id => document.getElementById(id);
const liveValueLimit = 500;
const liveReviewEndpoint = 'wss://questions-live-review.edankowicz.workers.dev';
const liveRoomLifetime = 2 * 60 * 60 * 1000;

function liveStorageKey(room, host) {
    return 'ksa_live_' + room + (host ? '_host' : '_guest');
}

function saveLiveSession() {
    const session = liveSession;
    if (!session || session.restoring) return;
    const snapshot = {
        ...session, channel: undefined, retryTimer: undefined, ratingRetryTimer: undefined,
        queue: [...session.queue], partnerQueue: session.partnerQueue ? [...session.partnerQueue] : null,
        pendingQuestion: session.pendingQuestion?.id, draftQuestion: session.draftQuestion?.id,
        activeQuestion: activeQuestion?.id, values: currentScenarioValues,
        inputs: Array.from(document.querySelectorAll('#inputContainer input'), input => input.value),
        phase: ['setupPhase', 'reviewPhase', 'completionState'].find(id => !liveElement(id).classList.contains('hidden')),
        profile: currentProfile, filter: currentFilter, memory: sessionMemory
    };
    try {
        sessionStorage.setItem(liveStorageKey(session.room, session.host), JSON.stringify(snapshot));
    } catch {
        // Continue the current review if this browser cannot save tab state.
    }
}

window.addEventListener('pagehide', saveLiveSession);
document.addEventListener('input', saveLiveSession);
document.addEventListener('change', saveLiveSession);

function liveQueue() {
    const now = Date.now();
    return questions.filter(question =>
        isQuestionAvailable(profiles[currentProfile][question.id], now, false, false)
    ).map(question => question.id);
}

const liveRatingReminder = liveElement('liveRatingReminder').textContent;

function renderLiveStatus(message) {
    const status = liveElement('liveStatus');
    status.textContent = message;
    status.classList.toggle('live-rating-reminder', message === liveRatingReminder);
}

function setLiveStatus(message) {
    if (liveSession) liveSession.status = message;
    liveElement('livePairingStatus').textContent = message;
    renderLiveStatus(message);
}

function startLiveHost() {
    if (liveSession) return;
    liveElement('liveTitle').textContent = 'Live Review';
    liveElement('liveBanner').hidden = true;
    liveElement('liveEndedNotice').textContent = '';
    const options = liveElement('liveInviteOptions');
    options.reset();
    options.hidden = false;
    liveElement('liveShareControls').hidden = true;
    setLiveStatus('');
    liveElement('liveDialog').showModal();
}

function createLiveInvite(event) {
    event.preventDefault();
    const editor = new FormData(event.currentTarget).get('scenarioEditor');
    startLiveSession(true, Date.now().toString(36) + '-' + crypto.randomUUID(), editor);
}

function openLiveInvite() {
    if (!location.hash.startsWith('#live=')) return;
    const params = new URLSearchParams(location.hash.slice(1));
    const room = params.get('live');
    const host = params.get('role') === 'host';
    if (!/^[a-z0-9]+-[a-f0-9-]{36}$/.test(room)) return;
    let saved;
    try {
        saved = JSON.parse(sessionStorage.getItem(liveStorageKey(room, host)));
    } catch { /* An invite can still be opened without saved tab state. */ }
    if (saved?.room !== room || saved.host !== host || !saved.token ||
        !profiles[saved.profile] || Date.now() - parseInt(room, 36) > liveRoomLifetime) saved = null;
    if (host && !Object.hasOwn(profiles, currentProfile)) return;
    if (host || saved) {
        startLiveSession(host, room, saved?.editor, saved);
        return true;
    }
    pendingLiveInvite = room;
    liveElement('liveTitle').textContent = 'Join Live Review';
    liveElement('liveUseProfile').textContent = `Join as ${currentProfile}`;
    liveElement('liveNewProfile').reset();
    liveElement('liveProfileError').hidden = true;
    liveElement('liveGuestProfile').hidden = false;
    setLiveStatus('');
    liveElement('liveDialog').showModal();
    const emptyDefaultGuest = currentProfile === 'Guest' && Object.hasOwn(profiles, 'Guest') &&
        Object.keys(profiles).length === 1 && Object.keys(profiles.Guest).length === 0;
    const canUseCurrentProfile = Object.hasOwn(profiles, currentProfile) && !emptyDefaultGuest;
    liveElement('liveProfileBack').hidden = !canUseCurrentProfile;
    showLiveGuestProfileForm(!canUseCurrentProfile);
    return true;
}

function showLiveGuestProfileForm(showForm) {
    liveElement('liveProfileChoices').hidden = showForm;
    liveElement('liveNewProfile').hidden = !showForm;
    liveElement(showForm ? 'liveProfileName' : 'liveUseProfile').focus();
}

function createLiveGuestProfile(event) {
    event.preventDefault();
    if (!pendingLiveInvite) return;
    const name = liveElement('liveProfileName').value.trim();
    if (!name || name in profiles) {
        const error = liveElement('liveProfileError');
        error.textContent = name ? 'That profile name is already in use. Choose another name.' : 'Enter a profile name.';
        error.hidden = false;
        liveElement('liveProfileName').focus();
        return;
    }
    profiles[name] = {};
    saveToStorage();
    currentProfile = name;
    localStorage.setItem('ksa_current_profile', name);
    updateProfileDropdown();
    initChapterFilters();
    joinLiveInvite();
}

function joinLiveInvite() {
    if (!pendingLiveInvite || !Object.hasOwn(profiles, currentProfile)) return;
    const room = pendingLiveInvite;
    pendingLiveInvite = null;
    startLiveSession(false, room);
}

function startLiveSession(host, room, editor, saved = null) {
    if (liveSession) return;
    liveElement('liveTitle').textContent = 'Live Review';
    liveElement('startLiveReview').hidden = true;
    liveElement('leaveLiveReview').hidden = false;
    liveElement('liveEndedNotice').textContent = '';
    liveElement('liveShareControls').hidden = true;
    liveElement('liveInviteOptions').hidden = true;
    liveElement('liveGuestProfile').hidden = true;
    const dialog = liveElement('liveDialog');
    if (!dialog.open) dialog.showModal();
    setLiveStatus(host ? 'Creating your private room…' : 'Joining Live Review…');
    const session = {
        host, room, token: crypto.randomUUID(), ready: false, queue: new Set(liveQueue()),
        outbox: [], nextClientSeq: 0, lastReceived: 0, retries: 0,
        editor, guestTurn: editor === 'guest',
        ratings: {},
        questionOrder: { count: 0, lastIndex: -1 },
        preferred: activeQuestion?.id,
        initialValues: !liveElement('reviewPhase').classList.contains('hidden')
            ? currentScenarioValues : null
    };
    if (saved) {
        Object.assign(session, saved, {
            queue: new Set(saved.queue), partnerQueue: saved.partnerQueue ? new Set(saved.partnerQueue) : null,
            pendingQuestion: questions.find(question => question.id === saved.pendingQuestion),
            draftQuestion: questions.find(question => question.id === saved.draftQuestion), retries: 0
        });
        currentProfile = saved.profile;
        localStorage.setItem('ksa_current_profile', currentProfile);
        currentFilter = saved.filter;
        sessionMemory = saved.memory || {};
        activeQuestion = questions.find(question => question.id === saved.activeQuestion) || null;
        currentScenarioValues = saved.values || [];
        updateProfileDropdown();
    }
    liveSession = session;
    setLiveMenuState(session);
    initChapterFilters();
    updateLiveSessionProgress(session);
    liveElement('liveProgressColumns').hidden = false;
    const url = new URL(location.href);
    url.hash = 'live=' + room + (host ? '&role=host' : '');
    history.replaceState(history.state, '', url);
    if (saved?.ready) restoreLiveView(session, saved);
    saveLiveSession();
    connectLiveSession(session);
}

function restoreLiveView(session, saved) {
    session.restoring = true;
    liveElement('liveDialog').close();
    liveElement('liveBanner').hidden = false;
    if (activeQuestion && session.shown) renderQuestionScenario(activeQuestion, saved.values);
    if (activeQuestion && saved.phase === 'setupPhase') {
        setupCreativity((session.editing ? activeQuestion : session.draftQuestion ?? activeQuestion).text);
        document.querySelectorAll('#inputContainer input').forEach((input, index) => {
            input.value = saved.inputs[index] || '';
        });
    } else if (saved.phase !== 'reviewPhase') {
        waitForLiveQuestion(saved.status || 'Rejoining Live Review…');
    }
    liveElement('cancelLiveEdit').hidden = !session.editing;
    setLiveRatingEnabled(Boolean(session.shown && !session.rated));
    showLiveRatingWait(session);
    if (session.passive && session.shown && !session.finished) showPassiveLiveQuestion(session);
    liveElement('liveContinueHostOnly').hidden = !session.offerHostOnly;
    updateLiveEditButton(session);
    liveElement('livePartnerName').textContent = session.partnerName || '';
    liveElement('livePartner').hidden = !session.partnerName;
    setLiveStatus(saved.status || 'Rejoining Live Review…');
    session.restoring = false;
}

function initializeLivePair(session) {
    if (session.ready) return;
    session.ready = true;
    liveElement('liveDialog').close();
    liveElement('liveBanner').hidden = false;
    document.querySelector('.btn-back').hidden = true;
    setLiveRatingEnabled(false);
    waitForLiveQuestion(session.host
        ? 'Connected. Finding questions due for both of you…'
        : 'Connected. Waiting for the first shared question.');
    sendLive({ type: 'profile', name: currentProfile.trim().slice(0, 120) || 'Guest', scenarioEdits: true, inputTurns: true, earlyDrafts: true });
    if (!session.host) sendLive({ type: 'queue', ids: [...session.queue] });
}

function connectLiveSession(session) {
    const { host, room } = session;
    const channel = new WebSocket(liveReviewEndpoint + '/live/' + room + '/' + (host ? 'host' : 'guest') + '?token=' + session.token);
    session.channel = channel;
    channel.addEventListener('open', () => {
        if (session !== liveSession || channel !== session.channel) return;
        for (const message of session.outbox) channel.send(JSON.stringify(message));
        retryGuestRating(session);
    });
    channel.addEventListener('message', event => {
        if (session !== liveSession || channel !== session.channel || typeof event.data !== 'string' || event.data.length > 128000) return;
        let message;
        try {
            message = JSON.parse(event.data);
        } catch {
            return;
        }
        if (message?.type === 'ended') {
            showLiveEnded(session.ready ? `${session.partnerName || 'Your partner'} ended the session.` : undefined);
            return;
        }
        if (message?.type === 'ack' && Number.isSafeInteger(message.clientSeq)) {
            session.outbox = session.outbox.filter(item => item.clientSeq > message.clientSeq);
            saveLiveSession();
            return;
        }
        if (Number.isSafeInteger(message?.serverSeq)) {
            if (message.serverSeq <= session.lastReceived) {
                channel.send(JSON.stringify({ type: 'ack', serverSeq: message.serverSeq }));
                return;
            }
            session.lastReceived = message.serverSeq;
        }
        if (message?.type === 'inviting' && host && !session.ready) {
            const url = new URL(location.href);
            url.hash = 'live=' + room;
            liveElement('liveShare').value = url.href;
            liveElement('liveShareControls').hidden = false;
            setLiveStatus('Share this private link with your partner.');
        } else if (message?.type === 'connected') {
            session.retries = 0;
            initializeLivePair(session);
        } else if (message?.type === 'resumed') {
            session.retries = 0;
            if (message.paired) initializeLivePair(session);
            else {
                const url = new URL(location.href);
                url.hash = 'live=' + room;
                liveElement('liveShare').value = url.href;
                liveElement('liveShareControls').hidden = false;
            }
            renderLiveStatus(message.partnerOnline ? session.status || 'Reconnected.'
                : `Waiting for ${session.partnerName || 'your partner'} to reconnect. Your place is saved.`);
            if (message.paired && session.host && session.shown && session.rated && session.partnerRated && !session.editing) {
                nextLiveQuestion();
            } else if (message.paired && message.partnerOnline) {
                if (session.host && session.partnerQueue) sendLiveChapterSummary();
                resendLiveRevision(session);
            }
        } else if (message?.type === 'partner-disconnected') {
            renderLiveStatus(`${session.partnerName || 'Your partner'} disconnected. Waiting for them to reconnect…`);
        } else if (message?.type === 'partner-reconnected') {
            initializeLivePair(session);
            renderLiveStatus(session.status || `${session.partnerName || 'Your partner'} reconnected.`);
            if (session.host && session.partnerQueue) sendLiveChapterSummary();
            resendLiveRevision(session);
        } else if (session.ready) {
            receiveLiveMessage(session, message);
        }
        saveLiveSession();
        if (Number.isSafeInteger(message?.serverSeq)) channel.send(JSON.stringify({ type: 'ack', serverSeq: message.serverSeq }));
    });
    channel.addEventListener('close', event => {
        if (session !== liveSession || channel !== session.channel) return;
        if (event.code === 1000 || event.code === 4001 || Date.now() - parseInt(room, 36) > liveRoomLifetime) {
            showLiveEnded(event.code === 4001 ? 'This session was opened in another connection.' : undefined);
            return;
        }
        liveElement('liveBanner').hidden = false;
        renderLiveStatus(session.retries < 6
            ? 'Connection interrupted. Reconnecting…'
            : 'Could not reconnect. Reload to try again, or leave Live Review.');
        if (session.retries < 6) {
            session.retryTimer = setTimeout(() => {
                if (session === liveSession) connectLiveSession(session);
            }, Math.min(1000 * 2 ** session.retries++, 10000));
        }
        saveLiveSession();
    });
}

function showLiveEnded(message = 'This session has ended.') {
    endLiveReview(false);
    liveElement('liveEndedNotice').textContent = message;
}

function endLiveReview(notify = true) {
    if (pendingLiveInvite) {
        pendingLiveInvite = null;
        history.replaceState(history.state, '', location.pathname + location.search);
        liveElement('liveGuestProfile').hidden = true;
        liveElement('liveDialog').close();
        init();
        return;
    }
    const session = liveSession;
    if (notify && session?.channel.readyState === WebSocket.OPEN) session.channel.send(JSON.stringify({ type: 'leave' }));
    clearTimeout(session?.retryTimer);
    clearTimeout(session?.ratingRetryTimer);
    if (session) {
        try { sessionStorage.removeItem(liveStorageKey(session.room, session.host)); } catch { /* Storage may be unavailable. */ }
        history.replaceState(history.state, '', location.pathname + location.search);
    }
    liveSession = null;
    liveElement('liveProgressColumns').hidden = true;
    liveElement('startLiveReview').hidden = false;
    liveElement('leaveLiveReview').hidden = true;
    session?.channel.close();
    liveElement('liveDialog').close();
    liveElement('liveBanner').hidden = true;
    liveElement('liveContinueHostOnly').hidden = true;
    liveElement('livePartner').hidden = true;
    liveElement('livePartnerName').textContent = '';
    setLiveMenuState(null);
    const back = document.querySelector('.btn-back');
    back.hidden = false;
    back.textContent = '← Edit inputs';
    liveElement('cancelLiveEdit').hidden = true;
    setLiveRatingEnabled(true);
    if (session) loadNextQuestion();
}

function setLiveMenuState(session) {
    const chapterFilter = liveElement('chapterFilter');
    const infoButton = liveElement('studyInfoButton');
    const studyMenuBar = liveElement('studyMenuBar');
    chapterFilter.open = false;
    liveElement('liveDetailsToggle').setAttribute('aria-expanded', 'false');
    chapterFilter.inert = Boolean(session && !session.host);
    if (session) {
        liveElement('liveChapterControls').append(chapterFilter, infoButton);
    } else {
        studyMenuBar.prepend(chapterFilter);
        liveElement('soloChapterControls').append(infoButton);
    }
    studyMenuBar.hidden = Boolean(session);
    liveElement('liveBannerHeader').hidden = !session;
    const menu = liveElement('menu-tools');
    const progress = liveElement('progressContainer');
    menu.classList.remove('show-menu');
    liveElement('profileMenu').hidden = Boolean(session);
    liveElement('liveProfile').hidden = !session;
    liveElement('liveProfileNameLabel').textContent = session ? currentProfile : '';
    if (session) liveElement('liveProgress').append(progress);
    else menu.prepend(progress);
    document.querySelectorAll('[data-live-lock], .profile-switch-options button').forEach(button => {
        button.disabled = Boolean(session);
    });
    const profileSwitch = document.querySelector('.profile-switch-menu');
    profileSwitch.open = false;
    profileSwitch.inert = Boolean(session);
}

liveElement('liveDetailsToggle').addEventListener('click', event => {
    const toggle = event.currentTarget;
    const expanded = toggle.getAttribute('aria-expanded') === 'true';
    toggle.setAttribute('aria-expanded', String(!expanded));
    if (expanded) liveElement('chapterFilter').open = false;
});

liveElement('liveDialog').addEventListener('cancel', event => {
    event.preventDefault();
    endLiveReview();
});

async function copyLiveInvite() {
    const field = liveElement('liveShare');
    field.select();
    try {
        await navigator.clipboard.writeText(field.value);
        setLiveStatus('Invite copied. Send it to your partner.');
    } catch {
        setLiveStatus('The link is selected. Copy it and send it to your partner.');
    }
}

function sendLive(message) {
    const session = liveSession;
    const outgoing = { ...message, clientSeq: ++session.nextClientSeq };
    session.outbox.push(outgoing);
    saveLiveSession();
    if (session.channel.readyState === WebSocket.OPEN) session.channel.send(JSON.stringify(outgoing));
}


function waitForLiveQuestion(message) {
    ['setupPhase', 'reviewPhase', 'completionState'].forEach(id => liveElement(id).classList.add('hidden'));
    setLiveStatus(message);
}

function setLiveRatingEnabled(enabled) {
    document.querySelectorAll('#reviewPhase .tooltip-wrapper').forEach(wrapper => {
        wrapper.hidden = !enabled;
        wrapper.classList.toggle('hidden', !enabled);
        wrapper.querySelector('button').disabled = !enabled;
    });
    liveElement('liveRatingWait').hidden = enabled;
}

function getLiveChapterSummary() {
    const session = liveSession;
    if (!session) return null;
    if (!session.host) return session.chapterSummary ?? { filter: null, count: null };
    const shared = getLiveQuestionPool();
    const count = shared?.filter(question =>
        currentFilter === 'all' || currentFilter.includes(String(Number(question.chapter)))).length;
    return { filter: currentFilter, count: count ?? null };
}

function sendLiveChapterSummary() {
    sendLive({ type: 'chapter-summary', ...getLiveChapterSummary() });
}

function receiveLiveMessage(session, message) {
    if (message?.type === 'profile' && typeof message.name === 'string' &&
        message.name.trim() && message.name.length <= 120) {
        liveElement('livePartnerName').textContent = message.name;
        session.partnerName = message.name;
        liveElement('livePartner').hidden = false;
        session.scenarioEdits = message.scenarioEdits === true;
        session.inputTurns = message.inputTurns === true;
        session.earlyDrafts = message.earlyDrafts === true;
        updateLiveEditButton(session);
    } else if (message?.type === 'chapter-summary' && !session.host) {
        const { filter, count } = message;
        if (!Number.isSafeInteger(count) || count < 0 || count > questions.length ||
            (filter !== 'all' && (!Array.isArray(filter) || !filter.length ||
                filter.length > questions.length ||
                !filter.every(chapter => typeof chapter === 'string' && /^\d+$/.test(chapter))))) return;
        session.chapterSummary = { filter, count };
        initChapterFilters();
    } else if (message?.type === 'queue' && session.host && !session.partnerQueue) {
        if (!Array.isArray(message.ids) || message.ids.length > questions.length ||
            !message.ids.every(id => typeof id === 'string')) return;
        session.partnerQueue = new Set(message.ids);
        nextLiveQuestion();
    } else if (message?.type === 'draft' && !session.host && !session.finished &&
               session.queue.has(message.id) && session.draftQuestion?.id !== message.id) {
        const question = questions.find(item => item.id === message.id);
        if (!question || !scenarioInputCount(question)) return;
        session.draftQuestion = question;
        if (!session.shown) activeQuestion = question;
        if (!session.shown || session.rated) showLiveDraft(session);
    } else if (message?.type === 'draft-values' && session.host) {
        const draft = session.draftQuestion;
        if (session.shown && session.guestTurn && message.id === draft?.id && validLiveValues(draft, message.values)) {
            session.draftValues = message.values;
        } else if (session.waitingForDraft && message.id === session.pendingQuestion?.id &&
                   validLiveValues(session.pendingQuestion, message.values)) {
            session.waitingForDraft = false;
            shareLiveScenario(message.values);
        }
    } else if (message?.type === 'question' && !session.host && !session.finished) {
        const question = questions.find(item => item.id === message.id);
        const revision = message.revision ?? 0;
        if (!Number.isSafeInteger(revision) || revision < 0) return;
        const revised = session.shown && message.id === activeQuestion?.id && revision > session.revision;
        const fresh = (!session.shown || session.rated) && (!session.shown || message.id !== activeQuestion?.id);
        if (!question || (!fresh && !revised)) return;
        if (!validLiveValues(question, message.values)) return;
        if (revised && session.draftQuestion && !liveElement('setupPhase').classList.contains('hidden')) {
            session.draftInputs = Array.from(document.querySelectorAll('#inputContainer input'), input => input.value);
        } else if (fresh) {
            session.draftQuestion = null;
            session.draftInputs = null;
            session.draftValues = null;
        }
        if (fresh) session.passive = !session.queue.has(question.id);
        session.queue.delete(question.id);
        activeQuestion = question;
        session.revision = revision;
        renderQuestionScenario(question, message.values);
        showLiveRating(session);
    } else if (message?.type === 'rated' && session.shown && message.id === activeQuestion?.id) {
        const revision = message.revision ?? 0;
        if (revision !== session.revision) {
            if (Number.isSafeInteger(revision) && revision >= 0 && revision < session.revision) {
                resendLiveRevision(session);
            }
            return;
        }
        session.partnerRated = true;
        if (session.editing) return;
        if (session.rated) {
            if (session.host) nextLiveQuestion();
            else if (session.draftValues) showLiveDraft(session);
            else if (!session.draftQuestion) showLiveRatingWait(session);
        } else {
            setLiveStatus(`${session.partnerName || 'Your partner'} is waiting. Choose Answered Confidently or Needs Review when you’re ready.`);
            if (session.host) prepareLiveDraft(session);
        }
    } else if (message?.type === 'done' && !session.host && (!session.shown || session.rated)) {
        session.finished = true;
        waitForLiveQuestion(session.passive ? 'No more host questions due.' : 'No more shared questions due.');
    }
}

function scenarioInputCount(question) {
    return new Set(question.text.match(/\[[^\]]*\]/g)).size;
}

function validLiveValues(question, values) {
    return Array.isArray(values) && values.length === scenarioInputCount(question) &&
        values.every(value => typeof value === 'string' && value.length <= liveValueLimit);
}

function showLiveDraft(session) {
    const partner = session.partnerName || 'your partner';
    if (session.draftValues) {
        waitForLiveQuestion(!session.shown || session.partnerRated
            ? 'Inputs ready. Opening the shared question…'
            : `Inputs ready. Waiting for ${partner} to rate the current question…`);
        return;
    }
    setLiveStatus('Your turn. Fill in the inputs and click Generate Question.');
    setupCreativity(session.draftQuestion.text);
    if (session.draftInputs) {
        document.querySelectorAll('#inputContainer input').forEach((input, index) => {
            input.value = session.draftInputs[index] ?? '';
        });
        session.draftInputs = null;
    }
}

function prepareLiveDraft(session) {
    if (session.hostOnly || session.editing || session.draftQuestion ||
        (session.guestTurn ? !session.partnerRated || !session.earlyDrafts : !session.rated)) return;
    const shared = getLiveSharedQuestions().filter(question =>
        currentFilter === 'all' || currentFilter.includes(String(Number(question.chapter))));
    if (!shared.length) return;
    const order = { ...session.questionOrder };
    const question = pickReviewQuestion(shared, order, currentFilter.length === 1);
    if (!scenarioInputCount(question)) return;
    session.questionOrder = order;
    session.draftQuestion = question;
    if (session.guestTurn) {
        setLiveStatus(`${session.partnerName || 'Your partner'} is preparing the next question. Rate this question when you’re ready.`);
        sendLive({ type: 'draft', id: question.id });
    }
    else showLiveDraft(session);
}

function nextLiveQuestion() {
    const session = liveSession;
    const allShared = getLiveQuestionPool();
    const shared = allShared.filter(question => currentFilter === 'all' || currentFilter.includes(String(Number(question.chapter))));
    const draft = session.draftQuestion;
    const draftValues = session.draftValues;
    const drafting = draft && !session.guestTurn && !liveElement('setupPhase').classList.contains('hidden');
    session.draftQuestion = null;
    session.draftValues = null;
    session.pendingQuestion = null;
    session.shown = false;
    session.offerHostOnly = false;
    liveElement('liveContinueHostOnly').hidden = true;
    if (!draft && !shared.length) {
        initChapterFilters();
        sendLiveChapterSummary();
        if (allShared.length) {
            waitForLiveQuestion(session.hostOnly ? 'No host questions are due in these chapters. Choose another chapter to continue.' : 'No shared questions are due in these chapters. Choose another chapter to continue.');
            return;
        }
        if (!session.hostOnly && session.queue.size) {
            session.offerHostOnly = true;
            liveElement('liveContinueHostOnly').hidden = false;
            waitForLiveQuestion('No more shared questions due. You can continue with your remaining questions while your partner follows along.');
            saveLiveSession();
            return;
        }
        session.finished = true;
        waitForLiveQuestion(session.hostOnly ? 'No more host questions due.' : 'No more shared questions due.');
        sendLive({ type: 'done' });
        return;
    }
    const preferred = shared.find(question => question.id === session.preferred);
    activeQuestion = draft ?? pickReviewQuestion(shared, session.questionOrder, currentFilter.length === 1, preferred);
    session.queue.delete(activeQuestion.id);
    session.pendingQuestion = activeQuestion;
    session.revision = 0;
    session.rated = false;
    session.partnerRated = false;
    initChapterFilters();
    sendLiveChapterSummary();
    if (draftValues) {
        shareLiveScenario(draftValues);
    } else if (!session.hostOnly && session.inputTurns && session.guestTurn && scenarioInputCount(activeQuestion)) {
        session.waitingForDraft = true;
        waitForLiveQuestion(`${session.partnerName || 'Your partner'} is filling in the inputs.`);
        if (!draft) sendLive({ type: 'draft', id: activeQuestion.id });
    } else if (drafting) {
        setLiveStatus('Your turn. Fill in the inputs to prepare the shared scenario.');
    } else if (preferred && session.initialValues) {
        if (session.initialValues.every(value => value.length <= liveValueLimit)) {
            shareLiveScenario(session.initialValues);
        } else {
            setLiveStatus('Your turn. Fill in the inputs to prepare the shared scenario.');
            setupCreativity(activeQuestion.text);
        }
    } else {
        setLiveStatus('Your turn. Fill in the inputs to prepare the shared scenario.');
        setupCreativity(activeQuestion.text);
    }
    session.preferred = null;
    session.initialValues = null;
}

function getLiveSharedQuestions() {
    const session = liveSession;
    if (!session?.partnerQueue) return null;
    return questions.filter(question => session.queue.has(question.id) && session.partnerQueue.has(question.id));
}

function getLiveQuestionPool() {
    const session = liveSession;
    return session.hostOnly ? questions.filter(question => session.queue.has(question.id)) : getLiveSharedQuestions();
}

function continueHostOnly() {
    const session = liveSession;
    if (!session?.host || !session.offerHostOnly || session.finished) return;
    session.hostOnly = true;
    nextLiveQuestion();
    saveLiveSession();
}

function updateLiveChapters() {
    const session = liveSession;
    if (!session.host || !session.partnerQueue) return;
    session.questionOrder.count = 0;
    session.questionOrder.lastIndex = -1;
    if (session.shown || session.waitingForDraft || session.finished) {
        sendLiveChapterSummary();
        return;
    }
    if (session.pendingQuestion) {
        const question = session.pendingQuestion;
        if (currentFilter === 'all' || currentFilter.includes(String(Number(question.chapter)))) {
            session.questionOrder.count = 1;
            session.questionOrder.lastIndex = questions.indexOf(question);
            sendLiveChapterSummary();
            return;
        }
        session.queue.add(question.id);
    }
    nextLiveQuestion();
}

function shareLiveScenario(values) {
    const session = liveSession;
    if (!session?.ready) return;
    const drafting = session.draftQuestion && (!session.shown || session.rated) && !session.editing &&
        (!session.host || !session.guestTurn);
    if (!drafting && (!session.host || session.waitingForDraft || (session.shown && !session.editing))) return;
    if (values.some(value => value.length > liveValueLimit)) {
        showPhase('setupPhase');
        setLiveStatus('Keep each scenario entry to 500 characters or fewer.');
        return;
    }
    if (drafting) {
        if (session.draftValues) return;
        session.draftValues = values;
        showLiveDraft(session);
        if (!session.host) sendLive({ type: 'draft-values', id: session.draftQuestion.id, values });
        else saveLiveSession();
        return;
    }
    const revised = session.editing;
    if (revised && values.every((value, index) => value === currentScenarioValues[index])) {
        cancelLiveScenarioEdit();
        return;
    }
    if (revised) session.revision++;
    if (!revised && session.editor === 'turns' && values.length) session.guestTurn = !session.guestTurn;
    session.pendingQuestion = null;
    session.editing = false;
    liveElement('cancelLiveEdit').hidden = true;
    renderQuestionScenario(activeQuestion, values);
    showLiveRating(session);
    sendLive({ type: 'question', id: activeQuestion.id, values, revision: session.revision });
}

function resendLiveRevision(session) {
    if (!session.host || !session.shown || session.revision === 0) return;
    const id = activeQuestion.id;
    const revision = session.revision;
    sendLive({ type: 'question', id, values: currentScenarioValues, revision });
    if (session.rated) sendLive({ type: 'rated', id, revision });
}

function updateLiveEditButton(session) {
    const button = document.querySelector('.btn-back');
    button.hidden = !(session.host && session.scenarioEdits && session.shown && currentScenarioValues.length);
    if (!button.hidden) button.textContent = 'Edit Inputs';
}

function editLiveScenario() {
    const session = liveSession;
    if (!session?.host || !session.scenarioEdits || !session.shown || !currentScenarioValues.length ||
        (session.draftQuestion && !session.guestTurn)) return;
    session.editing = true;
    setupCreativity(activeQuestion.text);
    document.querySelectorAll('#inputContainer input').forEach((input, index) => {
        input.value = currentScenarioValues[index];
    });
    liveElement('cancelLiveEdit').hidden = false;
    setLiveStatus('Edit the inputs, then generate the question to share your changes.');
    saveLiveSession();
}

function cancelLiveScenarioEdit() {
    const session = liveSession;
    if (!session?.editing) return;
    session.editing = false;
    liveElement('cancelLiveEdit').hidden = true;
    if (session.rated && session.partnerRated) {
        nextLiveQuestion();
        return;
    }
    showPhase('reviewPhase');
    setLiveStatus(session.rated ? '' : session.partnerRated
        ? `${session.partnerName || 'Your partner'} is waiting for your response.`
        : liveRatingReminder);
    prepareLiveDraft(session);
    saveLiveSession();
}

function showLiveRating(session) {
    session.shown = true;
    session.rated = false;
    session.partnerRated = Boolean(session.host && session.hostOnly);
    setLiveRatingEnabled(true);
    updateLiveEditButton(session);
    setLiveStatus(liveRatingReminder);
    if (session.passive) showPassiveLiveQuestion(session);
}

function showPassiveLiveQuestion(session) {
    session.rated = true;
    setLiveRatingEnabled(false);
    liveElement('liveRatingWait').hidden = true;
    setLiveStatus('This question is not due for you. Follow along; your progress will not change.');
}

function showLiveRatingWait(session) {
    liveElement('liveRatingWait').textContent = !session.host && session.partnerRated
        ? 'Your rating is saved. Waiting for the host to open the next question.'
        : `Rating saved. Waiting for ${session.partnerName || 'your partner'}…`;
}

function retryGuestRating(session, attempts = 3) {
    clearTimeout(session.ratingRetryTimer);
    if (session.host || session.passive || !session.shown || !session.rated || session.finished ||
        !attempts || session.channel.readyState !== WebSocket.OPEN) return;
    const id = activeQuestion.id;
    const revision = session.revision;
    const channel = session.channel;
    session.ratingRetryTimer = setTimeout(() => {
        if (liveSession !== session || session.channel !== channel || channel.readyState !== WebSocket.OPEN ||
            !session.shown || !session.rated || session.finished ||
            activeQuestion?.id !== id || session.revision !== revision) return;
        const pending = session.outbox.find(message =>
            message.type === 'rated' && message.id === id && message.revision === revision);
        if (pending) channel.send(JSON.stringify(pending));
        else sendLive({ type: 'rated', id, revision });
        retryGuestRating(session, attempts - 1);
    }, 3000);
}

function updateLiveSessionProgress(session) {
    const ratings = Object.values(session.ratings);
    liveElement('liveMasteredCount').textContent = ratings.filter(status => status === 'confident').length;
    liveElement('liveNeedsReviewCount').textContent = ratings.filter(status => status === 'review').length;
}

function rateLiveQuestion(status) {
    const session = liveSession;
    session.ratings[activeQuestion.id] = status;
    updateLiveSessionProgress(session);
    session.rated = true;
    showLiveRatingWait(session);
    setLiveRatingEnabled(false);
    setLiveStatus('');
    sendLive({ type: 'rated', id: activeQuestion.id, revision: session.revision });
    retryGuestRating(session);
    if (session.host && session.partnerRated) nextLiveQuestion();
    else if (session.host) prepareLiveDraft(session);
    else if (session.draftQuestion) showLiveDraft(session);
}
