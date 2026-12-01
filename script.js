'use strict';

/* =========================================================================
 * Echo-Link — transmission de texte par le son (modulation FSK)
 *
 * Trame envoyée :
 *   [préambule 400 ms] [longueur : 1 octet] [message UTF-8] [CRC-8 : 1 octet]
 *
 * - Le préambule est une fréquence dédiée qui réveille le récepteur.
 * - La fin du préambule (passage vers une fréquence de données) sert de
 *   top de synchronisation : le récepteur échantillonne ensuite chaque bit
 *   en son milieu, sans dériver (horloge recalée sur ce top).
 * - L'octet de longueur indique exactement combien d'octets lire : plus
 *   besoin de deviner la fin du message à partir du silence.
 * - Le CRC-8 permet de savoir si le message reçu est intact.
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
const MAX_BYTES = 120;         // Taille max du message (octets UTF-8)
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
    duration: $('duration'),
    btnEmit: $('btnEmit'),
    emitStatus: $('emitStatus'),
    emitProgress: $('emitProgress'),
    btnListen: $('btnListen'),
    rxStatus: $('rxStatus'),
    rxProgress: $('rxProgress'),
    received: $('receivedText'),
    integrity: $('integrity'),
    btnCopy: $('btnCopy'),
    spectrum: $('spectrum'),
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
function crc8(bytes) {
    // CRC-8 polynôme 0x07 (ATM)
    let crc = 0;
    for (const b of bytes) {
        crc ^= b;
        for (let i = 0; i < 8; i++) {
            crc = (crc & 0x80) ? ((crc << 1) ^ 0x07) & 0xff : (crc << 1) & 0xff;
        }
    }
    return crc;
}

function buildFrame(text) {
    const payload = encoder.encode(text);
    const frame = new Uint8Array(payload.length + 2);
    frame[0] = payload.length;
    frame.set(payload, 1);
    frame[frame.length - 1] = crc8(frame.subarray(0, frame.length - 1));
    return frame;
}

function bytesToBits(bytes) {
    const bits = [];
    for (const b of bytes) {
        for (let i = 7; i >= 0; i--) bits.push((b >> i) & 1);
    }
    return bits;
}

function transmissionSeconds(byteCount) {
    return (PREAMBLE_MS + (byteCount + 2) * 8 * BIT_MS) / 1000;
}

// --- ÉMISSION ------------------------------------------------------------
let isTransmitting = false;

async function transmit(text) {
    const ctx = await getAudioContext();
    let profile = selectedProfile();
    if (!isProfileSupported(profile, ctx.sampleRate)) {
        profile = PROFILES.audible;
        setStatus(els.emitStatus, 'Ultrason non supporté ici : bascule en mode audible', 'warn');
    }

    const frame = buildFrame(text);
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
    setStatus(els.emitStatus, `Émission en cours (${profile.label.toLowerCase()})…`, 'busy');

    let raf;
    const tick = () => {
        const p = Math.min(1, Math.max(0, (ctx.currentTime - t0) / (tEnd - t0)));
        setProgress(els.emitProgress, p);
        if (p < 1) raf = requestAnimationFrame(tick);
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
    setProgress(els.emitProgress, 1);
    isTransmitting = false;
    updateEmitButton();
    setStatus(els.emitStatus, 'Message envoyé', 'ok');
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

function resetDecoder(cooldownMs = 0) {
    rx.state = 'idle';
    rx.profile = null;
    rx.candidate = null;
    rx.bits = [];
    rx.bytes = [];
    rx.expected = 0;
    rx.ignoreUntil = performance.now() + cooldownMs;
}

function processSpectrum(now) {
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
                rx.state = 'data';
                rx.nextSample = now + BIT_MS / 2;
                rx.bits = [];
                rx.bytes = [];
                rx.expected = 0;
                els.received.textContent = '';
                els.integrity.hidden = true;
                els.btnCopy.hidden = true;
                setProgress(els.rxProgress, 0);
                setStatus(els.rxStatus, 'Réception des données…', 'busy');
            } else if (now - rx.preambleSince > PREAMBLE_MS + 800 || start - noiseDb(p) < 3) {
                resetDecoder();
                setStatus(els.rxStatus, 'Signal perdu, en attente…', 'warn');
            }
            break;
        }

        case 'data': {
            if (now < rx.nextSample) break;
            rx.nextSample += BIT_MS;

            const p = rx.profile;
            const v0 = bandDb(p.f0);
            const v1 = bandDb(p.f1);
            if (Math.max(v0, v1) - noiseDb(p) < 3) {
                finishReception('lost');
                break;
            }
            rx.bits.push(v1 > v0 ? 1 : 0);
            if (rx.bits.length < 8) break;

            const byte = rx.bits.reduce((acc, b) => (acc << 1) | b, 0);
            rx.bits = [];

            if (rx.expected === 0) {
                if (byte < 1 || byte > MAX_BYTES) {
                    finishReception('badlength');
                    break;
                }
                rx.expected = byte;
                break;
            }

            rx.bytes.push(byte);
            if (rx.bytes.length <= rx.expected) {
                // Affichage progressif du texte en cours de réception.
                els.received.textContent = decoder.decode(new Uint8Array(rx.bytes.slice(0, rx.expected)));
            }
            setProgress(els.rxProgress, rx.bytes.length / (rx.expected + 1));

            if (rx.bytes.length === rx.expected + 1) finishReception('done');
            break;
        }
    }
}

function finishReception(reason) {
    const p = rx.profile;
    if (reason === 'done') {
        const payload = rx.bytes.slice(0, rx.expected);
        const ok = crc8([rx.expected, ...payload]) === rx.bytes[rx.expected];
        els.received.textContent = decoder.decode(new Uint8Array(payload));
        els.integrity.hidden = false;
        els.integrity.textContent = ok ? 'Intègre' : 'Possiblement corrompu';
        els.integrity.className = 'badge ' + (ok ? 'badge-ok' : 'badge-warn');
        els.btnCopy.hidden = false;
        setProgress(els.rxProgress, 1);
        setStatus(els.rxStatus, ok
            ? `Message reçu (${p.label.toLowerCase()}) — en attente du suivant`
            : 'Message reçu avec erreurs — rapprochez les appareils', ok ? 'ok' : 'warn');
    } else if (reason === 'lost') {
        if (els.received.textContent) {
            els.integrity.hidden = false;
            els.integrity.textContent = 'Incomplet';
            els.integrity.className = 'badge badge-warn';
        }
        setStatus(els.rxStatus, 'Signal interrompu — message incomplet', 'warn');
    } else {
        setStatus(els.rxStatus, 'Trame invalide ignorée, en attente…', 'warn');
    }
    // Petite pause pour ne pas redéclencher sur l'écho de fin.
    resetDecoder(250);
}

async function startListening() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        setStatus(els.rxStatus, 'Micro indisponible (HTTPS requis ou navigateur non compatible)', 'error');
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
        setStatus(els.rxStatus, 'En écoute — en attente d\'un signal…', 'busy');

        rx.timer = setInterval(() => processSpectrum(performance.now()), POLL_MS);
        drawSpectrum();
    } catch (err) {
        console.error(err);
        const denied = err && (err.name === 'NotAllowedError' || err.name === 'SecurityError');
        setStatus(els.rxStatus, denied ? 'Accès au micro refusé' : 'Erreur micro : ' + (err.message || err), 'error');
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
    if (updateStatus) setStatus(els.rxStatus, 'Écoute arrêtée', 'idle');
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
    const c = els.spectrum;
    const g = c.getContext('2d');
    const { w, h, dpr } = sizeCanvas();
    const styles = getComputedStyle(document.documentElement);
    const barColor = styles.getPropertyValue('--spectrum').trim() || '#007aff';
    const markColor = styles.getPropertyValue('--accent').trim() || '#ff9f0a';

    const binHz = audioCtx.sampleRate / rx.analyser.fftSize;
    const fMin = 1500;
    const fMax = Math.min(20000, audioCtx.sampleRate / 2);
    const iMin = Math.floor(fMin / binHz);
    const iMax = Math.min(rx.spectrum.length - 1, Math.ceil(fMax / binHz));
    const n = iMax - iMin + 1;
    const barW = w / n;

    g.clearRect(0, 0, w, h);
    g.fillStyle = barColor;
    for (let i = 0; i < n; i++) {
        const db = rx.spectrum[iMin + i];
        const v = Number.isFinite(db) ? Math.min(1, Math.max(0, (db + 110) / 80)) : 0;
        const bh = Math.max(dpr, v * h);
        g.fillRect(i * barW, h - bh, Math.max(dpr, barW - dpr * 0.5), bh);
    }

    // Repères des fréquences du mode sélectionné
    const p = rx.profile || selectedProfile();
    g.fillStyle = markColor;
    for (const f of [p.start, p.f0, p.f1]) {
        if (f > fMax) continue;
        const x = ((f / binHz) - iMin) * barW;
        g.fillRect(x, 0, dpr, h);
    }

    rx.raf = requestAnimationFrame(drawSpectrum);
}

// --- UI ------------------------------------------------------------------
function setStatus(el, text, kind = 'idle') {
    el.textContent = text;
    el.dataset.kind = kind;
}

function setProgress(el, ratio) {
    el.style.setProperty('--p', String(Math.round(ratio * 1000) / 10) + '%');
    el.setAttribute('aria-valuenow', String(Math.round(ratio * 100)));
}

function updateCounter() {
    const bytes = encoder.encode(els.message.value).length;
    const over = bytes > MAX_BYTES;
    els.counter.textContent = `${bytes} / ${MAX_BYTES} octets`;
    els.counter.classList.toggle('over', over);
    els.duration.textContent = bytes ? `≈ ${Math.ceil(transmissionSeconds(bytes))} s` : '';
    updateEmitButton();
}

function updateEmitButton() {
    const bytes = encoder.encode(els.message.value).length;
    els.btnEmit.disabled = isTransmitting || bytes === 0 || bytes > MAX_BYTES;
    els.btnEmit.querySelector('.btn-label').textContent = isTransmitting ? 'Émission…' : 'Envoyer';
}

function updateListenButton() {
    els.btnListen.setAttribute('aria-pressed', String(isListening));
    els.btnListen.querySelector('.btn-label').textContent = isListening ? 'Arrêter l\'écoute' : 'Écouter';
    document.body.classList.toggle('listening', isListening);
}

async function onEmit() {
    const text = els.message.value;
    if (!text || isTransmitting) return;
    if (encoder.encode(text).length > MAX_BYTES) return;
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
        els.btnCopy.textContent = 'Copié ✓';
    } catch {
        els.btnCopy.textContent = 'Échec';
    }
    setTimeout(() => { els.btnCopy.textContent = 'Copier'; }, 1500);
});

els.modeInputs.forEach((input) => input.addEventListener('change', () => {
    setStatus(els.emitStatus, `Mode ${selectedProfile().label.toLowerCase()} sélectionné`, 'idle');
}));

document.addEventListener('visibilitychange', () => {
    if (document.hidden && isListening) {
        setStatus(els.rxStatus, 'Gardez la page au premier plan pendant la réception', 'warn');
    }
});

window.addEventListener('resize', () => { if (!isListening) clearSpectrum(); });

updateCounter();
updateListenButton();
