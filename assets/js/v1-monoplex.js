'use strict';

/* =========================================================================
 * Echo-Link — transmission de texte par le son (modulation FSK)
 *
 * Trame envoyée :
 *   [préambule 400 ms] [taille : 1 octet ou plus] [message UTF-8] [CRC-16 : 2 octets]
 *
 * - Le préambule est une fréquence dédiée qui réveille le récepteur.
 * - La fin du préambule (passage vers une fréquence de données) sert de
 *   top de synchronisation : le récepteur échantillonne ensuite chaque bit
 *   en son milieu, sans dériver (horloge recalée sur ce top).
 * - L'octet de longueur indique exactement combien d'octets lire : plus
 *   besoin de deviner la fin du message à partir du silence.
 * - Le CRC-16 permet de savoir si le message reçu est intact.
 * ========================================================================= */

// --- CONFIGURATION -------------------------------------------------------
const PROFILES = {
    // Quasi inaudible pour la plupart des adultes, mais dépend du matériel.
    ultrasound: { id: 'ultrasound', label: 'Ultrason', start: 17000, f0: 17800, f1: 18600 },
    // Audible mais beaucoup plus fiable (tous les haut-parleurs/micros).
    audible:    { id: 'audible',    label: 'Audible',  start: 2400,  f0: 3200,  f1: 4000  },
};

const BIT_MS = 100;            // Durée d'un bit
const PREAMBLE_MS = 400;       // Durée du préambule
const VOLUME = 0.5;
const FFT_SIZE = 1024;         // ~21 ms de fenêtre à 48 kHz : tient dans un bit
const MIN_SNR_DB = 12;         // Marge au-dessus du bruit pour valider un signal
const PREAMBLE_MIN_MS = 150;   // Durée minimale de préambule détectée
const POLL_MS = 5;             // Fréquence d'analyse du micro

// --- ÉLÉMENTS DU DOM -----------------------------------------------------
const $ = (id) => document.getElementById(id);
const els = {
    message: $('message'),
    counter: $('counter'),
    btnEmit: $('btnEmit'),
    emitStatus: $('emitStatus'),
    emitTape: $('emitTape'),
    btnListen: $('btnListen'),
    rxStatus: $('rxStatus'),
    rxTape: $('rxTape'),
    received: $('receivedText'),
    integrity: $('integrity'),
    btnCopy: $('btnCopy'),
    spectrum: $('spectrum'),
    tabs: document.querySelectorAll('[role="tab"]'),
    modeInputs: document.querySelectorAll('input[name="mode"]'),
};

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: false });

// --- AUDIO CONTEXT -------------------------------------------------------
let audioCtx = null;

async function getAudioContext() {
    if (!audioCtx) {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) throw new Error('Web Audio non supporté par ce navigateur');
        audioCtx = new Ctx();
    }
    // Sur iOS/Chrome le contexte démarre « suspendu » tant qu'il n'y a pas eu de geste.
    if (audioCtx.state === 'suspended') await audioCtx.resume();
    return audioCtx;
}

function isProfileSupported(profile, sampleRate) {
    return profile.f1 + 500 < sampleRate / 2;
}

function selectedProfile() {
    const checked = document.querySelector('input[name="mode"]:checked');
    return PROFILES[checked ? checked.value : 'ultrasound'];
}

// --- CODAGE --------------------------------------------------------------
// La trame (taille, message, contrôle) est construite par frame.js.

function bytesToBits(bytes) {
    const bits = [];
    for (const b of bytes) {
        for (let i = 7; i >= 0; i--) bits.push((b >> i) & 1);
    }
    return bits;
}

function transmissionSeconds(byteCount) {
    return (PREAMBLE_MS + frameLength(byteCount) * 8 * BIT_MS) / 1000;
}

// --- ÉMISSION ------------------------------------------------------------
let isTransmitting = false;

async function transmit(text) {
    const ctx = await getAudioContext();
    let profile = selectedProfile();
    if (!isProfileSupported(profile, ctx.sampleRate)) {
        profile = PROFILES.audible;
        setStatus(els.emitStatus, 'Cet appareil ne gère pas l\'ultrason : envoi en mode audible.', 'warn');
    }

    const { frame, head } = buildFrame(text);
    const bits = bytesToBits(frame);
    const bitSec = BIT_MS / 1000;
    const preSec = PREAMBLE_MS / 1000;

    const t0 = ctx.currentTime + 0.05;
    const tEnd = t0 + preSec + bits.length * bitSec;

    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.connect(gain);
    gain.connect(ctx.destination);

    // Rampes d'attaque/relâche : évitent les « clics » parasites.
    gain.gain.setValueAtTime(0, t0);
    gain.gain.linearRampToValueAtTime(VOLUME, t0 + 0.01);
    gain.gain.setValueAtTime(VOLUME, tEnd - 0.01);
    gain.gain.linearRampToValueAtTime(0, tEnd);

    osc.frequency.setValueAtTime(profile.start, t0);
    bits.forEach((bit, i) => {
        osc.frequency.setValueAtTime(bit ? profile.f1 : profile.f0, t0 + preSec + i * bitSec);
    });

    isTransmitting = true;
    updateEmitButton();
    renderFrameTape(els.emitTape, frame, text, head);
    setStatus(els.emitStatus, `Émission en cours (${profile.label.toLowerCase()})…`, 'busy');

    // Minuteur en temps réel, sur l'horloge du son (celle qui joue les bits).
    const total = tEnd - t0;
    let shown = -1;
    let raf;
    const tick = () => {
        const played = Math.floor((ctx.currentTime - t0 - preSec) / bitSec) + 1;
        markPlayed(els.emitTape, Math.max(0, played));
        const elapsed = Math.min(total, Math.max(0, ctx.currentTime - t0));
        if (Math.floor(elapsed) !== shown) {
            shown = Math.floor(elapsed);
            els.counter.textContent = `Émission : ${formatClock(elapsed)} sur ${formatClock(total)}, encore ${formatClock(total - elapsed)}`;
        }
        if (played <= bits.length) raf = requestAnimationFrame(tick);
    };
    tick();

    await new Promise((resolve) => {
        osc.onended = resolve;
        osc.start(t0);
        osc.stop(tEnd + 0.02);
    });

    cancelAnimationFrame(raf);
    osc.disconnect();
    gain.disconnect();
    markPlayed(els.emitTape, bits.length);
    isTransmitting = false;
    updateEmitButton();
    updateCounter();
    setStatus(els.emitStatus, `Message envoyé en ${formatClock(tEnd - t0)}.`, 'ok');
}

// --- RÉCEPTION -----------------------------------------------------------
const rx = {
    stream: null,
    source: null,
    analyser: null,
    spectrum: null,
    timer: null,
    raf: null,
    state: 'idle',
};

let isListening = false;

function bandDb(freq) {
    const binHz = audioCtx.sampleRate / rx.analyser.fftSize;
    const i = Math.round(freq / binHz);
    const s = rx.spectrum;
    return Math.max(s[i - 1] ?? -Infinity, s[i], s[i + 1] ?? -Infinity);
}

function noiseDb(profile) {
    // Bruit de fond estimé = médiane du spectre autour des fréquences utilisées.
    const binHz = audioCtx.sampleRate / rx.analyser.fftSize;
    const lo = Math.max(1, Math.floor((profile.start - 1500) / binHz));
    const hi = Math.min(rx.spectrum.length - 1, Math.ceil((profile.f1 + 1500) / binHz));
    const vals = Array.from(rx.spectrum.subarray(lo, hi + 1)).filter(Number.isFinite).sort((a, b) => a - b);
    return vals.length ? vals[vals.length >> 1] : -120;
}

const audioNowMs = () => audioCtx.currentTime * 1000;

function resetDecoder(cooldownMs = 0) {
    rx.state = 'idle';
    rx.profile = null;
    rx.candidate = null;
    rx.bits = [];
    rx.bytes = [];
    rx.header = null;
    rx.committed = false;
    rx.pending = [];
    rx.ignoreUntil = (audioCtx ? audioNowMs() : 0) + cooldownMs;
}

// Le récepteur cadence sa lecture sur l'horloge du son et non sur celle du
// navigateur : les deux peuvent dériver, ce qui faisait décrocher la lecture
// au bout d'une dizaine de secondes.
function processSpectrum() {
    const now = audioNowMs();
    rx.analyser.getFloatFrequencyData(rx.spectrum);
    if (now < rx.ignoreUntil) return;

    switch (rx.state) {
        case 'idle': {
            // Cherche un préambule dans l'un des deux modes (détection automatique).
            let found = null;
            for (const p of Object.values(PROFILES)) {
                if (!isProfileSupported(p, audioCtx.sampleRate)) continue;
                const start = bandDb(p.start);
                if (start - noiseDb(p) > MIN_SNR_DB && start > Math.max(bandDb(p.f0), bandDb(p.f1))) {
                    found = p;
                    break;
                }
            }
            if (found) {
                if (!rx.candidate || rx.candidate.profile !== found) {
                    rx.candidate = { profile: found, since: now, lastSeen: now };
                }
                rx.candidate.lastSeen = now;
                if (now - rx.candidate.since >= PREAMBLE_MIN_MS) {
                    rx.state = 'preamble';
                    rx.profile = found;
                    rx.preambleSince = rx.candidate.since;
                    setStatus(els.rxStatus, `Signal détecté (${found.label.toLowerCase()})…`, 'busy');
                }
            } else if (rx.candidate && now - rx.candidate.lastSeen > 40) {
                rx.candidate = null; // Faux départ (bruit ponctuel)
            }
            break;
        }

        case 'preamble': {
            const p = rx.profile;
            const start = bandDb(p.start);
            const data = Math.max(bandDb(p.f0), bandDb(p.f1));
            if (data > start && data - noiseDb(p) > MIN_SNR_DB) {
                // Fin du préambule = top de synchro. La latence de la FFT
                // (fenêtre / 2) se compense : lire à edge + (k + ½)·bit
                // revient à centrer la fenêtre sur le milieu de chaque bit.
                // L'écran n'est pas encore touché : le message affiché reste
                // tant que la taille du nouveau n'a pas été lue.
                rx.state = 'data';
                rx.dataStart = now;
                rx.nextSample = now + BIT_MS / 2;
                rx.bits = [];
                rx.bytes = [];
                rx.header = null;
                rx.committed = false;
                rx.pending = [];
                setStatus(els.rxStatus, 'Réception des données…', 'busy');
            } else if (now - rx.preambleSince > PREAMBLE_MS + 800 || start - noiseDb(p) < 3) {
                resetDecoder();
                setStatus(els.rxStatus, 'Signal perdu, en attente…', 'warn');
            }
            break;
        }

        case 'data': {
            updateRxClock(now);
            if (now < rx.nextSample) break;
            rx.nextSample += BIT_MS;

            const p = rx.profile;
            const v0 = bandDb(p.f0);
            const v1 = bandDb(p.f1);
            if (Math.max(v0, v1) - noiseDb(p) < 3) {
                finishReception('lost');
                break;
            }
            const bit = v1 > v0 ? 1 : 0;
            if (rx.committed) rxTapeBit(bit);
            else rx.pending.push(bit);
            rx.bits.push(bit);
            if (rx.bits.length < 8) break;

            rx.bytes.push(rx.bits.reduce((acc, b) => (acc << 1) | b, 0));
            rx.bits = [];

            if (!rx.header) {
                const header = readLength(rx.bytes);
                if (header === null) break; // la taille continue sur l'octet suivant
                if (header.error) {
                    finishReception('badlength');
                    break;
                }
                rx.header = header;
                commitReception();
                break;
            }

            const { head, len } = rx.header;
            const got = rx.bytes.length - head;
            // Affichage progressif (moins souvent pour les très longs messages).
            if (got <= len && (len < 2000 || got % 16 === 0 || got === len)) {
                els.received.textContent = decoder.decode(new Uint8Array(rx.bytes.slice(head, head + got)));
            }
            if (rx.bytes.length === head + len + 2) finishReception('done');
            break;
        }
    }
}

// La taille est lue : c'est bien un nouveau message. L'ancien passe dans
// l'historique et l'écran se prépare pour le nouveau.
function commitReception() {
    inbox.archive();
    els.received.textContent = '';
    els.integrity.hidden = true;
    els.btnCopy.hidden = true;
    rxTapeReset();
    rx.pending.forEach(rxTapeBit);
    rx.pending = [];
    rx.committed = true;
    // Le récepteur connaît maintenant la taille, donc la durée exacte :
    // (octets de taille + message + 2 octets de contrôle) × 8 bits × 100 ms.
    const { head, len } = rx.header;
    rx.dataTotal = (head + len + 2) * 8 * BIT_MS;
    rx.clockShown = -1;
}

// Minuteur de réception : depuis le top de départ, sur l'horloge du son.
function updateRxClock(now) {
    const elapsed = (now - rx.dataStart) / 1000;
    const second = Math.floor(elapsed);
    if (second === rx.clockShown) return;
    rx.clockShown = second;
    if (!rx.committed) {
        setStatus(els.rxStatus, `Réception : ${formatClock(elapsed)}, lecture de la taille…`, 'busy');
        return;
    }
    const total = rx.dataTotal / 1000;
    const { len } = rx.header;
    setStatus(els.rxStatus, `Réception de ${len.toLocaleString('fr-FR')} ${len > 1 ? 'octets' : 'octet'} : ${formatClock(Math.min(elapsed, total))} sur ${formatClock(total)}, encore ${formatClock(Math.max(0, total - elapsed))}`, 'busy');
}

function finishReception(reason) {
    const p = rx.profile;
    if (reason === 'done') {
        const { head, len } = rx.header;
        const ok = checkFrame(rx.bytes, head, len);
        const text = decoder.decode(new Uint8Array(rx.bytes.slice(head, head + len)));
        els.received.textContent = text;
        inbox.set(text, ok);
        setIntegrity(ok ? 'Message intact' : 'Message altéré', ok);
        els.btnCopy.hidden = false;
        if (ok) {
            renderFrameTape(els.rxTape, new Uint8Array(rx.bytes), text, head);
            markPlayed(els.rxTape, rx.bytes.length * 8);
        } else {
            els.rxTape.classList.add('corrupt');
        }
        setStatus(els.rxStatus, ok
            ? `Message reçu en ${p.label.toLowerCase()}, en ${formatClock(rx.dataTotal / 1000)}. En attente du suivant.`
            : 'Message reçu avec des erreurs. Rapprochez les appareils et renvoyez-le.', ok ? 'ok' : 'warn');
    } else if (reason === 'lost' && rx.committed) {
        // On garde ce qui a été reçu, même incomplet.
        const text = els.received.textContent;
        inbox.set(text, false);
        if (text) {
            setIntegrity('Message incomplet', false);
            els.btnCopy.hidden = false;
        }
        els.rxTape.classList.add('corrupt');
        setStatus(els.rxStatus, 'Le signal s\'est coupé avant la fin. Le début du message est conservé.', 'warn');
    } else if (reason === 'lost') {
        setStatus(els.rxStatus, 'Signal perdu, en attente…', 'warn');
    } else {
        setStatus(els.rxStatus, 'Trame invalide ignorée, en attente…', 'warn');
    }
    // Petite pause pour ne pas redéclencher sur l'écho de fin.
    resetDecoder(250);
}

async function startListening() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        setStatus(els.rxStatus, 'Micro inaccessible. Ouvrez la page en HTTPS, dans un navigateur récent.', 'error');
        return;
    }
    try {
        const ctx = await getAudioContext();
        rx.stream = await navigator.mediaDevices.getUserMedia({
            audio: { echoCancellation: false, autoGainControl: false, noiseSuppression: false },
        });
        rx.source = ctx.createMediaStreamSource(rx.stream);
        rx.analyser = ctx.createAnalyser();
        rx.analyser.fftSize = FFT_SIZE;
        rx.analyser.smoothingTimeConstant = 0; // Sinon les bits successifs se mélangent
        rx.analyser.minDecibels = -120;
        rx.analyser.maxDecibels = -20;
        rx.source.connect(rx.analyser);
        rx.spectrum = new Float32Array(rx.analyser.frequencyBinCount);

        resetDecoder();
        isListening = true;
        updateListenButton();
        setStatus(els.rxStatus, 'En écoute. Envoyez un message depuis l\'autre appareil.', 'busy');

        rx.timer = setInterval(processSpectrum, POLL_MS);
        drawSpectrum();
    } catch (err) {
        console.error(err);
        const denied = err && (err.name === 'NotAllowedError' || err.name === 'SecurityError');
        setStatus(els.rxStatus, denied ? 'Accès au micro refusé. Autorisez-le dans les réglages du navigateur, puis relancez l\'écoute.' : 'Erreur micro : ' + (err.message || err), 'error');
        stopListening(false);
    }
}

function stopListening(updateStatus = true) {
    clearInterval(rx.timer);
    cancelAnimationFrame(rx.raf);
    if (rx.source) rx.source.disconnect();
    if (rx.stream) rx.stream.getTracks().forEach((t) => t.stop()); // Libère le micro
    rx.stream = rx.source = rx.analyser = null;
    isListening = false;
    updateListenButton();
    clearSpectrum();
    if (updateStatus) setStatus(els.rxStatus, 'Écoute arrêtée.', 'idle');
}

// --- VISUALISATION DU SPECTRE --------------------------------------------
function sizeCanvas() {
    const c = els.spectrum;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(c.clientWidth * dpr);
    const h = Math.round(c.clientHeight * dpr);
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    return { w, h, dpr };
}

function clearSpectrum() {
    const { w, h } = sizeCanvas();
    els.spectrum.getContext('2d').clearRect(0, 0, w, h);
}

function drawSpectrum() {
    if (!isListening || !rx.analyser) return;
    rx.raf = requestAnimationFrame(drawSpectrum);
    const { w, h, dpr } = sizeCanvas();
    if (!w || !h) return; // onglet masqué
    const g = els.spectrum.getContext('2d');
    const css = getComputedStyle(document.documentElement);
    const line = css.getPropertyValue('--ink').trim();
    const mark = css.getPropertyValue('--accent').trim();

    const binHz = audioCtx.sampleRate / rx.analyser.fftSize;
    const fMin = 1500;
    const fMax = Math.min(20000, audioCtx.sampleRate / 2);
    const iMin = Math.floor(fMin / binHz);
    const iMax = Math.min(rx.spectrum.length - 1, Math.ceil(fMax / binHz));
    const xOf = (i) => ((i - iMin) / (iMax - iMin)) * w;

    g.clearRect(0, 0, w, h);

    // Repères : préambule, bit 0, bit 1 du mode en cours
    const p = rx.profile || selectedProfile();
    g.fillStyle = mark;
    for (const f of [p.start, p.f0, p.f1]) {
        if (f <= fMax) g.fillRect(xOf(f / binHz) - dpr, 0, 2 * dpr, h);
    }

    g.beginPath();
    for (let i = iMin; i <= iMax; i++) {
        const db = rx.spectrum[i];
        const v = Number.isFinite(db) ? Math.min(1, Math.max(0, (db + 110) / 80)) : 0;
        const y = h - dpr - v * (h - 2 * dpr);
        if (i === iMin) g.moveTo(xOf(i), y); else g.lineTo(xOf(i), y);
    }
    g.strokeStyle = line;
    g.lineWidth = 1.5 * dpr;
    g.lineJoin = 'round';
    g.stroke();
}

// --- LA BANDE DE BITS (fonctions communes dans tape.js) ---------------------
function renderEmitTape() {
    const text = els.message.value;
    if (isTransmitting) return;
    if (!text) {
        els.emitTape.innerHTML = '<p class="tape-empty">Les bits de votre message s\'afficheront ici.</p>';
        els.emitTape._bits = [];
        return;
    }
    const { frame, head } = buildFrame(text);
    renderFrameTape(els.emitTape, frame, text, head);
}

// Redessine la bande au plus une fois par image, même si l'on tape vite.
let emitTapeQueued = false;
function queueEmitTape() {
    if (emitTapeQueued) return;
    emitTapeQueued = true;
    requestAnimationFrame(() => {
        emitTapeQueued = false;
        renderEmitTape();
    });
}

function rxTapeReset() {
    els.rxTape.textContent = '';
    els.rxTape.classList.remove('corrupt');
    els.rxTape._bits = [];
    rx.tapeRow = null;
    rx.tapeCount = 0;
}

// Ajoute un bit reçu en direct, un groupe par octet.
function rxTapeBit(bit) {
    if (rx.tapeCount >= TAPE_MAX_BYTES * 8) {
        if (rx.tapeCount === TAPE_MAX_BYTES * 8) els.rxTape.append(tapeMoreNote());
        rx.tapeCount++;
        return;
    }
    if (rx.tapeCount % 8 === 0) {
        const first = rx.tapeCount === 0;
        const { glyph } = makeGlyph([], first ? 'taille' : '', first);
        rx.tapeRow = glyph.querySelector('.bits');
        els.rxTape.append(glyph);
    }
    const el = document.createElement('span');
    el.className = bit ? 'bit one played' : 'bit played';
    rx.tapeRow.append(el);
    rx.tapeCount++;
}

// --- UI ------------------------------------------------------------------
function setStatus(el, text, kind = 'idle') {
    el.textContent = text;
    el.dataset.kind = kind;
}

function setIntegrity(text, ok) {
    els.integrity.hidden = false;
    els.integrity.textContent = text;
    els.integrity.className = 'meta ' + (ok ? 'ok' : 'bad');
}

function updateCounter() {
    const bytes = encoder.encode(els.message.value).length;
    els.counter.textContent = bytes
        ? `${bytes.toLocaleString('fr-FR')} ${bytes > 1 ? 'octets' : 'octet'}, environ ${formatDuration(transmissionSeconds(bytes))} d'émission`
        : 'Aucune limite de longueur';
    updateEmitButton();
    queueEmitTape();
}

function updateEmitButton() {
    const bytes = encoder.encode(els.message.value).length;
    els.btnEmit.disabled = isTransmitting || bytes === 0;
    els.btnEmit.textContent = isTransmitting ? 'Émission…' : 'Envoyer le message';
}

function updateListenButton() {
    els.btnListen.setAttribute('aria-pressed', String(isListening));
    els.btnListen.textContent = isListening ? 'Arrêter l\'écoute' : 'Écouter';
    document.body.classList.toggle('listening', isListening);
}

function selectTab(tab, focus = false) {
    els.tabs.forEach((t) => {
        const on = t === tab;
        t.setAttribute('aria-selected', String(on));
        t.tabIndex = on ? 0 : -1;
        $(t.getAttribute('aria-controls')).hidden = !on;
    });
    if (focus) tab.focus();
}

els.tabs.forEach((tab, i) => {
    tab.addEventListener('click', () => selectTab(tab));
    tab.addEventListener('keydown', (e) => {
        if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
        const next = els.tabs[(i + (e.key === 'ArrowRight' ? 1 : -1) + els.tabs.length) % els.tabs.length];
        selectTab(next, true);
    });
});

async function onEmit() {
    const text = els.message.value;
    if (!text || isTransmitting) return;
    try {
        await transmit(text);
    } catch (err) {
        console.error(err);
        isTransmitting = false;
        updateEmitButton();
        setStatus(els.emitStatus, 'Erreur audio : ' + (err.message || err), 'error');
    }
}

els.btnEmit.addEventListener('click', onEmit);
els.message.addEventListener('input', updateCounter);
els.message.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        onEmit();
    }
});

els.btnListen.addEventListener('click', () => {
    if (isListening) stopListening();
    else startListening();
});

els.btnCopy.addEventListener('click', async () => {
    try {
        await navigator.clipboard.writeText(els.received.textContent);
        els.btnCopy.textContent = 'Texte copié';
    } catch {
        els.btnCopy.textContent = 'Copie impossible';
    }
    setTimeout(() => { els.btnCopy.textContent = 'Copier le texte'; }, 1500);
});

els.modeInputs.forEach((input) => input.addEventListener('change', () => {
    setStatus(els.emitStatus, `Le prochain envoi utilisera le mode ${selectedProfile().label.toLowerCase()}.`, 'idle');
}));

document.addEventListener('visibilitychange', () => {
    if (document.hidden && isListening) {
        setStatus(els.rxStatus, 'Gardez la page au premier plan pendant la réception', 'warn');
    }
});

window.addEventListener('resize', () => { if (!isListening) clearSpectrum(); });

updateCounter();
updateListenButton();
