'use strict';

/* =========================================================================
 * Echo-Link version 2 — multiplexage en fréquence
 *
 * Plusieurs canaux jouent en même temps. Chaque canal a sa propre paire de
 * fréquences (une pour le 0, une pour le 1) et transporte une partie du
 * message. Les parties sont des morceaux à la suite :
 *
 *   trame = [taille] [message UTF-8] [CRC-16]   (complétée par des zéros)
 *   canal 1 = octets 0 .. L-1, canal 2 = octets L .. 2L-1, etc.
 *
 * Tous les canaux partagent la même annonce et le même top de départ :
 * à chaque top, le récepteur lit un bit sur chaque canal.
 *
 * Le récepteur cadence sa lecture sur l'horloge du son (audioCtx.currentTime)
 * et non sur celle du navigateur : les deux peuvent dériver l'une par rapport
 * à l'autre, ce qui faisait décrocher la version 1 sur les longs messages.
 * ========================================================================= */

// --- CONFIGURATION -------------------------------------------------------
function makeProfile(id, label, start, base, step, channels) {
    const chans = [];
    for (let c = 0; c < channels; c++) {
        const f0 = base + 2 * c * step;
        chans.push({ f0, f1: f0 + step });
    }
    return { id, label, start, channels, chans, top: chans[channels - 1].f1, bottom: base };
}

const PROFILES = {
    // 4 canaux entre 17 200 et 18 600 Hz, annonce à 16 600 Hz
    ultrasound: makeProfile('ultrasound', 'Ultrason', 16600, 17200, 200, 4),
    // 8 canaux entre 2 600 et 5 600 Hz, annonce à 2 000 Hz
    audible: makeProfile('audible', 'Audible', 2000, 2600, 200, 8),
};

const SYMBOL_MS = 50;          // Durée d'un bit sur chaque canal
const PREAMBLE_MS = 300;       // Durée de l'annonce
const TOTAL_GAIN = 0.8;        // Volume total, partagé entre les canaux
const FFT_SIZE = 1024;
const MIN_SNR_DB = 12;         // Annonce : marge au-dessus du bruit
const EDGE_DROP_DB = 6;        // Top de départ : l'annonce a perdu la moitié de sa force
const CLARITY_MIN_DB = 5;      // Écart minimal entre le 0 et le 1 d'un canal pour croire à un message
const INTEG_MS = 10;           // Moyenne des mesures sur ± 10 ms autour du milieu de chaque bit
const PREAMBLE_MIN_MS = 120;
const POLL_MS = 5;
const RAMP_S = 0.003;          // Petites rampes : évitent les clics

// Durée de la version 1, pour comparer
const V1_SECONDS = (bytes) => (400 + frameLength(bytes) * 8 * 100) / 1000;

// --- ÉLÉMENTS DU DOM -----------------------------------------------------
const $ = (id) => document.getElementById(id);
const els = {
    message: $('message'),
    counter: $('counter'),
    btnEmit: $('btnEmit'),
    emitStatus: $('emitStatus'),
    emitLanes: $('emitLanes'),
    emitCaption: $('emitCaption'),
    btnListen: $('btnListen'),
    rxStatus: $('rxStatus'),
    rxLanes: $('rxLanes'),
    received: $('receivedText'),
    integrity: $('integrity'),
    btnCopy: $('btnCopy'),
    spectrum: $('spectrum'),
    tabs: document.querySelectorAll('[role="tab"]'),
    modeInputs: document.querySelectorAll('input[name="mode"]'),
};

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: false });

// --- AUDIO ---------------------------------------------------------------
let audioCtx = null;

async function getAudioContext() {
    if (!audioCtx) {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) throw new Error('Web Audio non supporté par ce navigateur');
        audioCtx = new Ctx();
    }
    if (audioCtx.state === 'suspended') await audioCtx.resume();
    return audioCtx;
}

const audioNowMs = () => audioCtx.currentTime * 1000;

function isProfileSupported(p, sampleRate) {
    return p.top + 500 < sampleRate / 2;
}

function selectedProfile() {
    const checked = document.querySelector('input[name="mode"]:checked');
    return PROFILES[checked ? checked.value : 'ultrasound'];
}

// --- CODAGE --------------------------------------------------------------
// La trame (taille, message, contrôle) est construite par frame.js.

// Nombre d'octets portés par chaque canal
const partLength = (length, channels) => Math.ceil(length / channels);

// Découpe la trame en N morceaux à la suite, complétés par des zéros.
function splitFrame(frame, channels) {
    const L = partLength(frame.length, channels);
    const padded = new Uint8Array(L * channels);
    padded.set(frame);
    return Array.from({ length: channels }, (_, c) => padded.subarray(c * L, (c + 1) * L));
}

function transmissionSeconds(byteCount, p) {
    return (PREAMBLE_MS + 8 * partLength(frameLength(byteCount), p.channels) * SYMBOL_MS) / 1000;
}

// --- ÉMISSION ------------------------------------------------------------
let isTransmitting = false;

async function transmit(text) {
    const ctx = await getAudioContext();
    let p = selectedProfile();
    if (!isProfileSupported(p, ctx.sampleRate)) {
        p = PROFILES.audible;
        setStatus(els.emitStatus, 'Cet appareil ne gère pas l\'ultrason : envoi en mode audible.', 'warn');
    }

    const { frame, head } = buildFrame(text);
    const parts = splitFrame(frame, p.channels);
    const symbols = parts[0].length * 8;
    const sym = SYMBOL_MS / 1000;
    const g = TOTAL_GAIN / p.channels; // volume partagé entre les canaux

    const t0 = ctx.currentTime + 0.05;
    const tData = t0 + PREAMBLE_MS / 1000;
    const tEnd = tData + symbols * sym;

    const master = ctx.createGain();
    master.connect(ctx.destination);
    master.gain.setValueAtTime(0, t0);
    master.gain.linearRampToValueAtTime(1, t0 + 0.01);
    master.gain.setValueAtTime(1, tEnd - 0.01);
    master.gain.linearRampToValueAtTime(0, tEnd);

    const nodes = [];
    const addTone = (freq, gainAt) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, t0);
        osc.connect(gain);
        gain.connect(master);
        gainAt(gain.gain);
        nodes.push(osc, gain);
        return osc;
    };

    // Annonce : un seul son, à plein volume, qui s'éteint au top de départ.
    addTone(p.start, (gp) => {
        gp.setValueAtTime(TOTAL_GAIN, t0);
        gp.setValueAtTime(TOTAL_GAIN, tData - RAMP_S);
        gp.linearRampToValueAtTime(0, tData);
    });

    // Un oscillateur par canal, muet pendant l'annonce.
    const oscs = parts.map((part, c) => {
        const { f0, f1 } = p.chans[c];
        const osc = addTone(f0, (gp) => {
            gp.setValueAtTime(0, t0);
            gp.setValueAtTime(0, tData - RAMP_S);
            gp.linearRampToValueAtTime(g, tData);
        });
        for (let k = 0; k < symbols; k++) {
            const bit = (part[k >> 3] >> (7 - (k & 7))) & 1;
            osc.frequency.setValueAtTime(bit ? f1 : f0, tData + k * sym);
        }
        return osc;
    });

    isTransmitting = true;
    updateEmitButton();
    renderLanes(els.emitLanes, frame, text, head, p);
    setStatus(els.emitStatus, `Émission sur ${p.channels} canaux (${p.label.toLowerCase()})…`, 'busy');

    // Minuteur en temps réel, sur l'horloge du son (celle qui joue les bits).
    const total = tEnd - t0;
    let shown = -1;
    let raf;
    const tick = () => {
        const played = Math.floor((ctx.currentTime - tData) / sym) + 1;
        markLanes(els.emitLanes, Math.max(0, played));
        const elapsed = Math.min(total, Math.max(0, ctx.currentTime - t0));
        if (Math.floor(elapsed) !== shown) {
            shown = Math.floor(elapsed);
            els.counter.textContent = `Émission : ${formatClock(elapsed)} sur ${formatClock(total)}, encore ${formatClock(total - elapsed)}`;
        }
        if (played <= symbols) raf = requestAnimationFrame(tick);
    };
    tick();

    const allOscs = nodes.filter((n) => n instanceof OscillatorNode);
    await new Promise((resolve) => {
        oscs[0].onended = resolve;
        allOscs.forEach((o) => { o.start(t0); o.stop(tEnd + 0.02); });
    });

    cancelAnimationFrame(raf);
    nodes.forEach((n) => n.disconnect());
    master.disconnect();
    markLanes(els.emitLanes, symbols);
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

function noiseDb(p) {
    const binHz = audioCtx.sampleRate / rx.analyser.fftSize;
    const lo = Math.max(1, Math.floor((Math.min(p.start, p.bottom) - 1000) / binHz));
    const hi = Math.min(rx.spectrum.length - 1, Math.ceil((p.top + 1000) / binHz));
    const vals = Array.from(rx.spectrum.subarray(lo, hi + 1)).filter(Number.isFinite).sort((a, b) => a - b);
    return vals.length ? vals[vals.length >> 1] : -120;
}

// Niveau typique des canaux : médiane du son le plus fort de chaque paire.
function channelsLevel(p) {
    const levels = p.chans.map(({ f0, f1 }) => Math.max(bandDb(f0), bandDb(f1))).sort((a, b) => a - b);
    return levels[levels.length >> 1];
}

function resetDecoder(cooldownMs = 0) {
    rx.state = 'idle';
    rx.profile = null;
    rx.candidate = null;
    rx.chanBits = [];
    rx.symbols = 0;
    rx.header = null;
    rx.L = null;
    rx.committed = false;
    rx.pending = [];
    rx.ignoreUntil = (audioCtx ? audioNowMs() : 0) + cooldownMs;
}

function processSpectrum() {
    const now = audioNowMs();
    rx.analyser.getFloatFrequencyData(rx.spectrum);
    if (now < rx.ignoreUntil) return;

    switch (rx.state) {
        case 'idle': {
            let found = null;
            for (const p of Object.values(PROFILES)) {
                if (!isProfileSupported(p, audioCtx.sampleRate)) continue;
                const start = bandDb(p.start);
                if (start - noiseDb(p) > MIN_SNR_DB && start > channelsLevel(p)) {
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
                    rx.startPeak = -Infinity;
                    setStatus(els.rxStatus, `Signal détecté (${found.label.toLowerCase()}, ${found.channels} canaux)…`, 'busy');
                }
            } else if (rx.candidate && now - rx.candidate.lastSeen > 40) {
                rx.candidate = null;
            }
            break;
        }

        case 'preamble': {
            const p = rx.profile;
            const start = bandDb(p.start);
            rx.startPeak = Math.max(rx.startPeak, start);
            // L'annonce perd la moitié de sa force (−6 dB) quand la moitié de la
            // fenêtre d'analyse a passé sa fin : c'est le top de départ, quel que
            // soit le volume des canaux.
            if (start < rx.startPeak - EDGE_DROP_DB) {
                rx.state = 'data';
                rx.dataStart = now;
                rx.clockShown = -1;
                rx.nextSample = now + SYMBOL_MS / 2;
                rx.chanBits = p.chans.map(() => []);
                resetAccumulators(p);
                rx.symbols = 0;
                rx.header = null;
                rx.L = null;
                rx.committed = false;
                rx.pending = [];
                rx.clarity = 0;
                rx.clarityN = 0;
                // L'écran n'est pas encore touché : le message affiché reste
                // tant que la taille du nouveau n'a pas été lue.
                setStatus(els.rxStatus, `Réception sur ${p.channels} canaux…`, 'busy');
            } else if (now - rx.preambleSince > PREAMBLE_MS + 800) {
                resetDecoder();
                setStatus(els.rxStatus, 'Signal perdu, en attente…', 'warn');
            }
            break;
        }

        case 'data': {
            updateRxClock(now);
            // On accumule les mesures autour du milieu du bit, puis on tranche.
            if (now < rx.nextSample - INTEG_MS) break;
            const p = rx.profile;
            p.chans.forEach(({ f0, f1 }, c) => {
                rx.acc0[c] += dbToPower(bandDb(f0));
                rx.acc1[c] += dbToPower(bandDb(f1));
            });
            rx.accN++;
            if (now < rx.nextSample + INTEG_MS) break;
            rx.nextSample += SYMBOL_MS;

            const noise = noiseDb(p);
            let lost = 0;
            p.chans.forEach((_, c) => {
                const p0 = rx.acc0[c] / rx.accN;
                const p1 = rx.acc1[c] / rx.accN;
                if (powerToDb(Math.max(p0, p1)) - noise < 3) lost++;
                rx.clarity += Math.abs(powerToDb(p1) - powerToDb(p0));
                rx.clarityN++;
                const bit = p1 > p0 ? 1 : 0;
                rx.chanBits[c].push(bit);
                if (rx.committed) rxLaneBit(c, bit);
                else rx.pending.push([c, bit]);
            });
            resetAccumulators(p);
            rx.symbols++;

            if (lost > p.channels / 2) {
                finishReception('lost');
                break;
            }

            // La taille est au début du canal 1 : on la lit octet par octet
            // (elle peut en occuper plusieurs pour les longs messages).
            if (!rx.header && rx.symbols % 8 === 0) {
                const header = readLength(bitsToBytes(rx.chanBits[0]));
                if (header && header.error) {
                    finishReception('badlength');
                    break;
                }
                if (header && rx.clarity / rx.clarityN < CLARITY_MIN_DB) {
                    // Les deux fréquences de chaque canal ont la même force :
                    // c'est du bruit après une fausse annonce, pas un message.
                    finishReception('noise');
                    break;
                }
                if (header) {
                    rx.header = header;
                    rx.L = partLength(header.head + header.len + 2, p.channels);
                    commitReception(p);
                }
            }

            if (rx.L !== null) {
                showPartialText();
                if (rx.symbols === rx.L * 8) finishReception('done');
            }
            break;
        }
    }
}

const dbToPower = (db) => (Number.isFinite(db) ? 10 ** (db / 10) : 0);
const powerToDb = (pw) => (pw > 0 ? 10 * Math.log10(pw) : -Infinity);

function resetAccumulators(p) {
    rx.acc0 = p.chans.map(() => 0);
    rx.acc1 = p.chans.map(() => 0);
    rx.accN = 0;
}

function bitsToBytes(bits) {
    const out = [];
    for (let i = 0; i + 8 <= bits.length; i += 8) {
        out.push(bits.slice(i, i + 8).reduce((acc, b) => (acc << 1) | b, 0));
    }
    return out;
}

// Rassemble les morceaux de chaque canal, dans l'ordre.
function assembleFrame() {
    const bytes = [];
    rx.chanBits.forEach((bits) => bytes.push(...bitsToBytes(bits)));
    return bytes.slice(0, rx.header.head + rx.header.len + 2);
}

// La taille est lue : c'est bien un nouveau message. L'ancien passe dans
// l'historique et l'écran se prépare pour le nouveau.
function commitReception(p) {
    inbox.archive();
    els.received.textContent = '';
    els.integrity.hidden = true;
    els.btnCopy.hidden = true;
    rxLanesReset(p);
    rx.pending.forEach(([c, bit]) => rxLaneBit(c, bit));
    rx.pending = [];
    rx.committed = true;
    // Le récepteur connaît maintenant la taille, donc la durée exacte :
    // L octets par canal × 8 bits × 50 ms.
    rx.dataTotal = rx.L * 8 * SYMBOL_MS;
    rx.clockShown = -1;
}

// Minuteur de réception : depuis le top de départ, sur l'horloge du son.
function updateRxClock(now) {
    const elapsed = (now - rx.dataStart) / 1000;
    const second = Math.floor(elapsed);
    if (second === rx.clockShown) return;
    rx.clockShown = second;
    const p = rx.profile;
    if (!rx.committed) {
        setStatus(els.rxStatus, `Réception sur ${p.channels} canaux : ${formatClock(elapsed)}, lecture de la taille…`, 'busy');
        return;
    }
    const total = rx.dataTotal / 1000;
    const { len } = rx.header;
    setStatus(els.rxStatus, `Réception de ${len.toLocaleString('fr-FR')} ${len > 1 ? 'octets' : 'octet'} sur ${p.channels} canaux : ${formatClock(Math.min(elapsed, total))} sur ${formatClock(total)}, encore ${formatClock(Math.max(0, total - elapsed))}`, 'busy');
}

// Affiche ce qui est déjà lisible : chaque canal livre son morceau en parallèle,
// donc le texte se remplit à plusieurs endroits à la fois.
function showPartialText() {
    const L = rx.L;
    const { head, len } = rx.header;
    // Pour les très longs messages, on rafraîchit moins souvent.
    if (len > 2000 && rx.symbols % 32 !== 0) return;
    const full = Math.floor(rx.symbols / 8);
    const bytes = [];
    rx.chanBits.forEach((bits) => {
        const got = bitsToBytes(bits);
        for (let i = 0; i < L; i++) bytes.push(i < full ? got[i] : 0x20);
    });
    const payload = bytes.slice(head, head + len);
    els.received.textContent = decoder.decode(new Uint8Array(payload)).replace(/�/g, ' ');
}

function finishReception(reason) {
    const p = rx.profile;
    if (reason === 'done') {
        const { head, len } = rx.header;
        const frame = assembleFrame();
        const ok = checkFrame(frame, head, len);
        const text = decoder.decode(new Uint8Array(frame.slice(head, head + len)));
        els.received.textContent = text;
        inbox.set(text, ok);
        setIntegrity(ok ? 'Message intact' : 'Message altéré', ok);
        els.btnCopy.hidden = false;
        if (ok) {
            renderLanes(els.rxLanes, new Uint8Array(frame), text, head, p);
            markLanes(els.rxLanes, rx.L * 8);
        } else {
            els.rxLanes.classList.add('corrupt');
        }
        setStatus(els.rxStatus, ok
            ? `Message reçu sur ${p.channels} canaux, en ${formatClock(rx.dataTotal / 1000)}. En attente du suivant.`
            : 'Message reçu avec des erreurs. Rapprochez les appareils et renvoyez-le.', ok ? 'ok' : 'warn');
    } else if (reason === 'lost' && rx.committed) {
        // On garde ce qui a été reçu, même incomplet.
        const text = els.received.textContent;
        inbox.set(text, false);
        if (text.trim()) {
            setIntegrity('Message incomplet', false);
            els.btnCopy.hidden = false;
        }
        els.rxLanes.classList.add('corrupt');
        setStatus(els.rxStatus, 'Le signal s\'est coupé avant la fin. Ce qui a été reçu est conservé.', 'warn');
    } else if (reason === 'lost' || reason === 'noise') {
        setStatus(els.rxStatus, 'Faux départ ignoré, en attente…', 'warn');
    } else {
        setStatus(els.rxStatus, 'Trame invalide ignorée, en attente…', 'warn');
    }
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
        rx.analyser.smoothingTimeConstant = 0;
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
        setStatus(els.rxStatus, denied
            ? 'Accès au micro refusé. Autorisez-le dans les réglages du navigateur, puis relancez l\'écoute.'
            : 'Erreur micro : ' + (err.message || err), 'error');
        stopListening(false);
    }
}

function stopListening(updateStatus = true) {
    clearInterval(rx.timer);
    cancelAnimationFrame(rx.raf);
    if (rx.source) rx.source.disconnect();
    if (rx.stream) rx.stream.getTracks().forEach((t) => t.stop());
    rx.stream = rx.source = rx.analyser = null;
    isListening = false;
    updateListenButton();
    if (updateStatus) setStatus(els.rxStatus, 'Écoute arrêtée.', 'idle');
}

// --- SPECTRE -------------------------------------------------------------
function sizeCanvas() {
    const c = els.spectrum;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(c.clientWidth * dpr);
    const h = Math.round(c.clientHeight * dpr);
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    return { w, h, dpr };
}

function drawSpectrum() {
    if (!isListening || !rx.analyser) return;
    rx.raf = requestAnimationFrame(drawSpectrum);
    const { w, h, dpr } = sizeCanvas();
    if (!w || !h) return;
    const g = els.spectrum.getContext('2d');
    const css = getComputedStyle(document.documentElement);
    const line = css.getPropertyValue('--ink').trim();
    const mark = css.getPropertyValue('--accent').trim();

    // Zoom sur la plage du mode en cours : annonce et canaux.
    const p = rx.profile || selectedProfile();
    const binHz = audioCtx.sampleRate / rx.analyser.fftSize;
    const fMin = Math.min(p.start, p.bottom) - 600;
    const fMax = Math.min(p.top + 600, audioCtx.sampleRate / 2);
    const iMin = Math.max(1, Math.floor(fMin / binHz));
    const iMax = Math.min(rx.spectrum.length - 1, Math.ceil(fMax / binHz));
    const xOf = (i) => ((i - iMin) / (iMax - iMin)) * w;

    g.clearRect(0, 0, w, h);
    g.fillStyle = mark;
    g.globalAlpha = 0.45;
    for (const f of [p.start, ...p.chans.flatMap(({ f0, f1 }) => [f0, f1])]) {
        g.fillRect(xOf(f / binHz) - dpr / 2, 0, dpr, h);
    }
    g.globalAlpha = 1;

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

// --- BANDE MULTIPISTE ----------------------------------------------------
const hz = (f) => f.toLocaleString('fr-FR');

function laneHead(p, c) {
    const name = document.createElement('span');
    name.className = 'lane-name';
    name.textContent = `Canal ${c + 1}`;
    const freq = document.createElement('span');
    freq.className = 'lane-freq';
    freq.textContent = `${hz(p.chans[c].f0)} / ${hz(p.chans[c].f1)} Hz`;
    name.append(freq);
    return name;
}

// Étiquette de chaque octet de la trame : taille, caractère, contrôle.
function byteLabels(frame, text, head) {
    const labels = new Array(frame.length).fill('');
    labels[0] = 'taille';
    labels[frame.length - 2] = 'contrôle';
    let offset = head;
    for (const ch of text) {
        labels[offset] = visibleChar(ch);
        offset += encoder.encode(ch).length;
    }
    return labels;
}

// Une piste par canal, chacune avec son morceau de la trame.
// Pour les longs messages, chaque piste ne dessine que son début.
const laneCap = (p) => Math.ceil(TAPE_MAX_BYTES / p.channels);

function renderLanes(container, frame, text, head, p) {
    container.textContent = '';
    container.classList.remove('corrupt');
    const parts = splitFrame(frame, p.channels);
    const L = parts[0].length;
    const cap = laneCap(p);
    const labels = byteLabels(frame, text, head);
    container._tapes = parts.map((part, c) => {
        const row = document.createElement('div');
        row.className = 'lane';
        const tape = document.createElement('div');
        tape.className = 'tape lane-tape';
        const bits = [];
        part.subarray(0, cap).forEach((byte, i) => {
            const idx = c * L + i;
            const service = idx < head || idx >= frame.length - 2;
            const label = idx < frame.length ? labels[idx] : 'vide';
            const { glyph, bitEls } = makeGlyph([byte], label, service);
            tape.append(glyph);
            bits.push(...bitEls);
        });
        tape._bits = bits;
        tape._played = 0;
        row.append(laneHead(p, c), tape);
        container.append(row);
        return tape;
    });
    if (L > cap) {
        container.append(tapeMoreNote(`Chaque canal porte ${L.toLocaleString('fr-FR')} octets : seuls les ${cap} premiers sont dessinés.`));
    }
}

function markLanes(container, count) {
    (container._tapes || []).forEach((tape) => markPlayed(tape, count));
}

function renderEmitLanes() {
    if (isTransmitting) return;
    const text = els.message.value;
    const p = selectedProfile();
    els.emitCaption.textContent =
        `${p.channels} canaux joués en même temps, chacun sur sa paire de fréquences. Chaque canal porte un morceau du message : plein pour 1, creux pour 0.`;
    if (!text) {
        els.emitLanes.innerHTML = '<p class="tape-empty">Les morceaux de votre message s\'afficheront ici, un par canal.</p>';
        els.emitLanes._tapes = [];
        return;
    }
    const { frame, head } = buildFrame(text);
    renderLanes(els.emitLanes, frame, text, head, p);
}

// Redessine les pistes au plus une fois par image, même si l'on tape vite.
let emitLanesQueued = false;
function queueEmitLanes() {
    if (emitLanesQueued) return;
    emitLanesQueued = true;
    requestAnimationFrame(() => {
        emitLanesQueued = false;
        renderEmitLanes();
    });
}

function rxLanesReset(p) {
    els.rxLanes.textContent = '';
    els.rxLanes.classList.remove('corrupt');
    rx.laneRows = p.chans.map((_, c) => {
        const row = document.createElement('div');
        row.className = 'lane';
        const tape = document.createElement('div');
        tape.className = 'tape lane-tape';
        row.append(laneHead(p, c), tape);
        els.rxLanes.append(row);
        return { tape, bits: null, count: 0 };
    });
}

function rxLaneBit(c, bit) {
    const lane = rx.laneRows[c];
    const cap = laneCap(rx.profile) * 8;
    if (lane.count >= cap) {
        if (c === 0 && lane.count === cap) els.rxLanes.append(tapeMoreNote());
        lane.count++;
        return;
    }
    if (lane.count % 8 === 0) {
        const first = c === 0 && lane.count === 0;
        const { glyph } = makeGlyph([], first ? 'taille' : '', first);
        lane.bits = glyph.querySelector('.bits');
        lane.tape.append(glyph);
    }
    const el = document.createElement('span');
    el.className = bit ? 'bit one played' : 'bit played';
    lane.bits.append(el);
    lane.count++;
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
    const p = selectedProfile();
    els.counter.textContent = bytes
        ? `${bytes.toLocaleString('fr-FR')} ${bytes > 1 ? 'octets' : 'octet'}, environ ${formatDuration(transmissionSeconds(bytes, p))} d'émission contre ${formatDuration(V1_SECONDS(bytes))} avec la version 1`
        : 'Aucune limite de longueur';
    updateEmitButton();
    queueEmitLanes();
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
    const p = selectedProfile();
    setStatus(els.emitStatus, `Le prochain envoi utilisera ${p.channels} canaux en mode ${p.label.toLowerCase()}.`, 'idle');
    updateCounter();
}));

document.addEventListener('visibilitychange', () => {
    if (document.hidden && isListening) {
        setStatus(els.rxStatus, 'Gardez la page au premier plan pendant la réception', 'warn');
    }
});

updateCounter();
updateListenButton();
