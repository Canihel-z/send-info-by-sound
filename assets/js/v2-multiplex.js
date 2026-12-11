'use strict';

/* =========================================================================
 * Echo-Link version 2 — multiplexage en fréquence, avec correction d'erreurs
 *
 * Plusieurs canaux jouent en même temps. Chaque canal a sa propre paire de
 * fréquences (une pour le 0, une pour le 1).
 *
 * Flux envoyé :
 *   [en-tête : type + taille, 5 octets | 6 octets de réparation]
 *   [bloc 1 : jusqu'à 200 octets de message | ~20 % de réparation]
 *   [bloc 2 …]                     (le contrôle CRC-16 termine le message)
 *
 * Entrelacement : l'octet n° i du flux part sur le canal i mod N, à tour de
 * rôle. Un canal faible abîme donc un octet sur N, réparti dans tous les
 * blocs, au lieu de détruire un morceau entier : la correction Reed-Solomon
 * (fec.js) peut alors réparer.
 *
 * Tous les canaux partagent la même annonce et le même top de départ :
 * à chaque top, le récepteur lit un bit sur chaque canal. Il cadence sa
 * lecture sur l'horloge du son (audioCtx.currentTime).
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
const ERASE_DB = 4;            // Octet « douteux » si un de ses bits a un écart 0/1 plus faible
const POLL_MS = 5;
const RAMP_S = 0.003;          // Petites rampes : évitent les clics

// Correction d'erreurs
const HEADER_DATA = 5;         // type (1 octet) + taille du message (4 octets)
const HEADER_NSYM = 6;         // répare 3 octets faux de l'en-tête
const HEADER_LEN = HEADER_DATA + HEADER_NSYM;
const BLOCK_DATA = 200;        // octets de message par bloc
const nsymFor = (k) => Math.max(8, 2 * Math.ceil(k * 0.1)); // ~20 % de réparation
const TYPE_MESSAGE = 0;
const TYPE_TEST = 1;
const TEST_BYTES = 160;        // taille du motif de test des canaux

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
    btnTest: $('btnTest'),
    diagBlock: $('diagBlock'),
    diagSummary: $('diagSummary'),
    diagTable: $('diagTable'),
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
// Emplacement des blocs pour un message de len octets.
function layout(len) {
    const bodyLen = len + 2; // message + CRC-16
    const blocks = [];
    let pos = HEADER_LEN;
    for (let off = 0; off < bodyLen; off += BLOCK_DATA) {
        const k = Math.min(BLOCK_DATA, bodyLen - off);
        const nsym = nsymFor(k);
        blocks.push({ start: pos, k, nsym, bodyOffset: off });
        pos += k + nsym;
    }
    return { blocks, total: pos };
}

// Motif de test, identique chez l'émetteur et le récepteur.
function testPattern(n) {
    let x = 0x2545f491;
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
        x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
        out[i] = x & 0xff;
    }
    return out;
}

// Construit le flux : en-tête protégé, puis blocs [données | réparation].
// kinds[i] dit à quoi sert chaque octet : head, data, crc ou parity.
function buildStream(payload, type) {
    const len = payload.length;
    const crc = crc16(payload);
    const body = new Uint8Array(len + 2);
    body.set(payload);
    body[len] = crc >> 8;
    body[len + 1] = crc & 0xff;
    const header = [type, (len >>> 24) & 0xff, (len >>> 16) & 0xff, (len >>> 8) & 0xff, len & 0xff];
    const { blocks, total } = layout(len);
    const stream = new Uint8Array(total);
    const kinds = new Array(total).fill('head', 0, HEADER_LEN);
    stream.set(RS.encode(header, HEADER_NSYM));
    for (const b of blocks) {
        stream.set(RS.encode(Array.from(body.subarray(b.bodyOffset, b.bodyOffset + b.k)), b.nsym), b.start);
        for (let i = 0; i < b.k; i++) kinds[b.start + i] = b.bodyOffset + i < len ? 'data' : 'crc';
        for (let i = 0; i < b.nsym; i++) kinds[b.start + b.k + i] = 'parity';
    }
    return { stream, kinds, len };
}

// Entrelacement : l'octet i va sur le canal i mod N, en position floor(i / N).
const positions = (total, channels) => Math.ceil(total / channels);

function transmissionSeconds(byteCount, p) {
    return (PREAMBLE_MS + 8 * positions(layout(byteCount).total, p.channels) * SYMBOL_MS) / 1000;
}

// --- ÉMISSION ------------------------------------------------------------
let isTransmitting = false;

async function transmit(text, type = TYPE_MESSAGE) {
    const ctx = await getAudioContext();
    let p = selectedProfile();
    if (!isProfileSupported(p, ctx.sampleRate)) {
        p = PROFILES.audible;
        setStatus(els.emitStatus, 'Cet appareil ne gère pas l\'ultrason : envoi en mode audible.', 'warn');
    }

    const payload = type === TYPE_TEST ? testPattern(TEST_BYTES) : encoder.encode(text);
    const built = buildStream(payload, type);
    const { stream } = built;
    const N = p.channels;
    const symbols = positions(stream.length, N) * 8;
    const sym = SYMBOL_MS / 1000;
    const g = TOTAL_GAIN / N; // volume partagé entre les canaux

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
    const oscs = p.chans.map(({ f0, f1 }, c) => {
        const osc = addTone(f0, (gp) => {
            gp.setValueAtTime(0, t0);
            gp.setValueAtTime(0, tData - RAMP_S);
            gp.linearRampToValueAtTime(g, tData);
        });
        for (let k = 0; k < symbols; k++) {
            const byte = stream[(k >> 3) * N + c] ?? 0;
            const bit = (byte >> (7 - (k & 7))) & 1;
            osc.frequency.setValueAtTime(bit ? f1 : f0, tData + k * sym);
        }
        return osc;
    });

    isTransmitting = true;
    updateEmitButton();
    renderLanes(els.emitLanes, built, type === TYPE_TEST ? null : text, p);
    setStatus(els.emitStatus, type === TYPE_TEST
        ? `Test des ${N} canaux en cours (${p.label.toLowerCase()})…`
        : `Émission sur ${N} canaux (${p.label.toLowerCase()})…`, 'busy');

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
    setStatus(els.emitStatus, type === TYPE_TEST
        ? `Test envoyé en ${formatClock(tEnd - t0)}. Les résultats s'affichent sur le récepteur.`
        : `Message envoyé en ${formatClock(tEnd - t0)}.`, 'ok');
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
    rx.chanClar = [];
    rx.symbols = 0;
    rx.header = null;
    rx.P = null;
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
                rx.chanClar = p.chans.map(() => []);
                rx.blockCache = new Map();
                resetAccumulators(p);
                rx.symbols = 0;
                rx.header = null;
                rx.P = null;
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
                const clarity = Math.abs(powerToDb(p1) - powerToDb(p0));
                rx.clarity += Number.isFinite(clarity) ? clarity : 0;
                rx.clarityN++;
                const bit = p1 > p0 ? 1 : 0;
                rx.chanBits[c].push(bit);
                rx.chanClar[c].push(Number.isFinite(clarity) ? clarity : 0);
                if (rx.committed) rxLaneBit(c, bit);
                else rx.pending.push([c, bit]);
            });
            resetAccumulators(p);
            rx.symbols++;

            if (lost > p.channels / 2) {
                finishReception('lost');
                break;
            }

            // L'en-tête occupe les premiers octets de tous les canaux.
            if (!rx.header && rx.symbols === positions(HEADER_LEN, p.channels) * 8) {
                if (rx.clarity / rx.clarityN < CLARITY_MIN_DB) {
                    // Les deux fréquences de chaque canal ont la même force :
                    // c'est du bruit après une fausse annonce, pas un message.
                    finishReception('noise');
                    break;
                }
                const header = decodeHeader();
                if (!header) {
                    finishReception('badheader');
                    break;
                }
                rx.header = header;
                rx.layout = layout(header.len);
                rx.P = positions(rx.layout.total, p.channels);
                commitReception(p);
            }

            if (rx.P !== null) {
                if (rx.symbols % 8 === 0) showPartialText();
                if (rx.symbols === rx.P * 8) finishReception('done');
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

// Octet n° i du flux (entrelacé), tel qu'il a été entendu.
function streamByte(i) {
    const N = rx.profile.channels;
    const bits = rx.chanBits[i % N];
    const at = Math.floor(i / N) * 8;
    let v = 0;
    for (let k = 0; k < 8; k++) v = (v << 1) | (bits[at + k] || 0);
    return v;
}

// Netteté d'un octet : le plus faible écart 0/1 parmi ses 8 bits.
function byteClarity(i) {
    const N = rx.profile.channels;
    const clar = rx.chanClar[i % N];
    const at = Math.floor(i / N) * 8;
    let min = Infinity;
    for (let k = 0; k < 8; k++) min = Math.min(min, clar[at + k] ?? 0);
    return min;
}

const bytesReceived = () => Math.floor(rx.symbols / 8) * rx.profile.channels;

// Décode un mot de code : d'abord tel quel, puis en signalant les octets
// douteux (écart 0/1 faible), ce qui permet d'en réparer deux fois plus.
function rsDecode(start, length, nsym) {
    const cw = [];
    for (let i = 0; i < length; i++) cw.push(streamByte(start + i));
    let res = RS.decode(cw, nsym);
    if (res) return res;
    const ranked = Array.from({ length }, (_, i) => i).sort((a, b) => byteClarity(start + a) - byteClarity(start + b));
    const doubtful = ranked.filter((i) => byteClarity(start + i) < ERASE_DB).slice(0, nsym);
    if (doubtful.length) res = RS.decode(cw, nsym, doubtful);
    if (res) return res;
    return RS.decode(cw, nsym, ranked.slice(0, Math.floor(nsym * 0.75)));
}

function decodeHeader() {
    const res = rsDecode(0, HEADER_LEN, HEADER_NSYM);
    if (!res) return null;
    const [type, a, b, c, d] = res.data;
    const len = ((a << 24) >>> 0) + (b << 16) + (c << 8) + d;
    if (type === TYPE_MESSAGE && len >= 1) return { type, len, corrected: res.corrected };
    if (type === TYPE_TEST && len === TEST_BYTES) return { type, len, corrected: res.corrected };
    return null;
}

// Décode un bloc entièrement reçu (résultat gardé en cache).
function decodeBlock(b) {
    if (!rx.blockCache.has(b.start)) rx.blockCache.set(b.start, rsDecode(b.start, b.k + b.nsym, b.nsym));
    return rx.blockCache.get(b.start);
}

// Corps du message (données + CRC) avec ce qu'on sait à cet instant :
// blocs complets réparés, fin du dernier bloc telle qu'entendue.
function currentBody() {
    const have = bytesReceived();
    const body = [];
    let failed = 0;
    const repaired = [];
    for (const b of rx.layout.blocks) {
        if (b.start + b.k + b.nsym <= have) {
            const res = decodeBlock(b);
            if (res) {
                body.push(...res.data);
                res.corrected.forEach((i) => repaired.push(b.start + i));
                continue;
            }
            failed++;
        }
        for (let i = 0; i < b.k && b.start + i < have; i++) body.push(streamByte(b.start + i));
        if (b.start + b.k > have) break;
    }
    return { body, failed, repaired };
}

// La taille est lue : c'est bien un nouveau message. L'ancien passe dans
// l'historique et l'écran se prépare pour le nouveau.
function commitReception(p) {
    // Un test des canaux ne remplace pas le message affiché.
    if (rx.header.type !== TYPE_TEST) {
        inbox.archive();
        els.received.textContent = '';
        els.integrity.hidden = true;
        els.btnCopy.hidden = true;
    }
    rxLanesReset(p);
    rx.pending.forEach(([c, bit]) => rxLaneBit(c, bit));
    rx.pending = [];
    rx.committed = true;
    els.diagBlock.hidden = rx.header.type !== TYPE_TEST;
    if (rx.header.type === TYPE_TEST) {
        els.diagSummary.textContent = 'Test en cours de réception…';
        els.diagTable.textContent = '';
    }
    // Le récepteur connaît maintenant la taille, donc la durée exacte :
    // positions par canal × 8 bits × 50 ms.
    rx.dataTotal = rx.P * 8 * SYMBOL_MS;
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
    const { len, type } = rx.header;
    const what = type === TYPE_TEST ? 'Test des canaux' : `Réception de ${len.toLocaleString('fr-FR')} ${len > 1 ? 'octets' : 'octet'}`;
    setStatus(els.rxStatus, `${what} sur ${p.channels} canaux : ${formatClock(Math.min(elapsed, total))} sur ${formatClock(total)}, encore ${formatClock(Math.max(0, total - elapsed))}`, 'busy');
}

// Affiche le texte dans l'ordre, au fil de la réception. Les blocs complets
// sont déjà réparés ; le reste est montré tel qu'entendu, erreurs comprises
// (un caractère illisible apparaît comme « � »).
function showPartialText() {
    if (rx.header.type === TYPE_TEST) return;
    const { len } = rx.header;
    if (len > 2000 && rx.symbols % 64 !== 0) return;
    const { body } = currentBody();
    els.received.textContent = decoder.decode(new Uint8Array(body.slice(0, len)));
}

// Résumé des réparations, canal par canal.
function repairSummary(positionsRepaired, N) {
    if (!positionsRepaired.length) return '';
    const perChan = new Array(N).fill(0);
    positionsRepaired.forEach((i) => perChan[i % N]++);
    const detail = perChan.map((n, c) => (n ? `canal ${c + 1} : ${n}` : '')).filter(Boolean).join(', ');
    const n = positionsRepaired.length;
    return `${n} ${n > 1 ? 'octets réparés' : 'octet réparé'} (${detail})`;
}

function finishReception(reason) {
    const p = rx.profile;
    if (reason === 'done' && rx.header.type === TYPE_TEST) {
        showDiagnostic(p);
        setStatus(els.rxStatus, `Test des canaux reçu en ${formatClock(rx.dataTotal / 1000)}. Résultats ci-dessous.`, 'ok');
    } else if (reason === 'done') {
        const { len } = rx.header;
        const { body, failed, repaired } = currentBody();
        const payload = body.slice(0, len);
        const crcOk = failed === 0 && ((body[len] << 8) | body[len + 1]) === crc16(payload);
        const text = decoder.decode(new Uint8Array(payload));
        els.received.textContent = text;
        inbox.set(text, crcOk);
        const allRepaired = rx.header.corrected.concat(repaired);
        const summary = repairSummary(allRepaired, p.channels);
        if (crcOk) {
            setIntegrity(summary ? `Message intact, ${summary}` : 'Message intact, aucune erreur', true);
        } else {
            const nb = rx.layout.blocks.length;
            setIntegrity(failed
                ? `Message altéré : ${failed} ${failed > 1 ? 'blocs' : 'bloc'} sur ${nb} trop abîmé${failed > 1 ? 's' : ''} pour être réparé${failed > 1 ? 's' : ''}`
                : 'Message altéré : le contrôle final ne correspond pas', false);
        }
        els.btnCopy.hidden = false;
        if (crcOk) {
            renderLanes(els.rxLanes, buildStream(new Uint8Array(payload), TYPE_MESSAGE), text, p);
            markLanes(els.rxLanes, rx.P * 8);
        } else {
            els.rxLanes.classList.add('corrupt');
        }
        setStatus(els.rxStatus, crcOk
            ? `Message reçu sur ${p.channels} canaux, en ${formatClock(rx.dataTotal / 1000)}. En attente du suivant.`
            : 'Message reçu avec des erreurs. Lancez un test des canaux pour voir lesquels lâchent.', crcOk ? 'ok' : 'warn');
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
    } else if (reason === 'lost' || reason === 'noise' || reason === 'badheader') {
        setStatus(els.rxStatus, 'Faux départ ignoré, en attente…', 'warn');
    }
    resetDecoder(250);
}

// --- TEST DES CANAUX -----------------------------------------------------
// Le récepteur connaît le motif envoyé : il compare bit à bit, canal par canal.
function showDiagnostic(p) {
    const N = p.channels;
    const expected = buildStream(testPattern(TEST_BYTES), TYPE_TEST).stream;
    const total = rx.P * N;
    const errors = new Array(N).fill(0);
    const bits = new Array(N).fill(0);
    const clar = new Array(N).fill(0);
    for (let i = 0; i < total; i++) {
        const c = i % N;
        const want = expected[i] ?? 0;
        let diff = streamByte(i) ^ want;
        while (diff) { errors[c] += diff & 1; diff >>= 1; }
        bits[c] += 8;
    }
    rx.chanClar.forEach((arr, c) => { clar[c] = arr.reduce((a, b) => a + b, 0) / (arr.length || 1); });

    const { failed } = currentBody();
    const rows = p.chans.map(({ f0, f1 }, c) => {
        const rate = (errors[c] / bits[c]) * 100;
        const state = rate < 1 ? 'bon' : rate < 5 ? 'fragile' : 'mauvais';
        return { c, f0, f1, rate, clarity: clar[c], state };
    });
    els.diagTable.textContent = '';
    const head = document.createElement('tr');
    ['Canal', 'Fréquences', 'Bits faux', 'Écart 0/1', 'État'].forEach((t) => {
        const th = document.createElement('th');
        th.scope = 'col';
        th.textContent = t;
        head.append(th);
    });
    const thead = document.createElement('thead');
    thead.append(head);
    const tbody = document.createElement('tbody');
    rows.forEach((r) => {
        const tr = document.createElement('tr');
        tr.className = 'diag-' + r.state;
        const cells = [
            `Canal ${r.c + 1}`,
            `${hz(r.f0)} / ${hz(r.f1)} Hz`,
            `${r.rate.toLocaleString('fr-FR', { maximumFractionDigits: 1 })} %`,
            `${Math.round(r.clarity)} dB`,
            r.state,
        ];
        cells.forEach((t, i) => {
            const td = document.createElement(i === 0 ? 'th' : 'td');
            if (i === 0) td.scope = 'row';
            td.textContent = t;
            tr.append(td);
        });
        tbody.append(tr);
    });
    els.diagTable.append(thead, tbody);

    const weak = rows.filter((r) => r.state !== 'bon').map((r) => r.c + 1);
    const verdict = failed
        ? 'Un message de cette taille n\'aurait pas pu être réparé.'
        : 'Un message de cette taille aurait été réparé.';
    els.diagSummary.textContent = weak.length
        ? `${weak.length} ${weak.length > 1 ? 'canaux fragiles ou mauvais' : 'canal fragile ou mauvais'} : ${weak.join(', ')}. ${verdict}`
        : `Tous les canaux sont bons. ${verdict}`;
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

// Étiquette de chaque octet du flux : caractère, en-tête, contrôle, réparation.
function streamLabels(built, text) {
    const { kinds } = built;
    const labels = new Array(kinds.length).fill('');
    labels[0] = 'en-tête';
    if (text !== null) {
        const chars = [...text];
        let ci = 0;
        let left = 0;
        for (let k = 0; k < kinds.length; k++) {
            if (kinds[k] !== 'data') continue;
            if (left === 0 && ci < chars.length) {
                labels[k] = visibleChar(chars[ci]);
                left = encoder.encode(chars[ci]).length;
                ci++;
            }
            left--;
        }
    }
    const firstCrc = kinds.indexOf('crc');
    if (firstCrc >= 0) labels[firstCrc] = 'contrôle';
    return labels;
}

// Une piste par canal : l'octet i du flux est sur la piste i mod N.
// Pour les longs messages, chaque piste ne dessine que son début.
const laneCap = (p) => Math.ceil(TAPE_MAX_BYTES / p.channels);

function renderLanes(container, built, text, p) {
    container.textContent = '';
    container.classList.remove('corrupt');
    const { stream, kinds } = built;
    const N = p.channels;
    const P = positions(stream.length, N);
    const cap = laneCap(p);
    const labels = streamLabels(built, text);
    container._tapes = p.chans.map((_, c) => {
        const row = document.createElement('div');
        row.className = 'lane';
        const tape = document.createElement('div');
        tape.className = 'tape lane-tape';
        const bits = [];
        for (let pos = 0; pos < Math.min(P, cap); pos++) {
            const idx = pos * N + c;
            const kind = idx < stream.length ? kinds[idx] : 'pad';
            const label = kind === 'pad' ? 'vide' : labels[idx];
            const { glyph, bitEls } = makeGlyph([stream[idx] ?? 0], label, kind !== 'data');
            if (kind === 'parity') glyph.classList.add('parity');
            tape.append(glyph);
            bits.push(...bitEls);
        }
        tape._bits = bits;
        tape._played = 0;
        row.append(laneHead(p, c), tape);
        container.append(row);
        return tape;
    });
    if (P > cap) {
        container.append(tapeMoreNote(`Chaque canal porte ${P.toLocaleString('fr-FR')} octets : seuls les ${cap} premiers sont dessinés.`));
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
        `${p.channels} canaux joués en même temps. Les octets sont distribués à tour de rôle sur les canaux. Les groupes pâles sont les octets de réparation ; plein pour 1, creux pour 0.`;
    if (!text) {
        els.emitLanes.innerHTML = '<p class="tape-empty">Les morceaux de votre message s\'afficheront ici, un par canal.</p>';
        els.emitLanes._tapes = [];
        return;
    }
    renderLanes(els.emitLanes, buildStream(encoder.encode(text), TYPE_MESSAGE), text, p);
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
        const { glyph } = makeGlyph([], first ? 'en-tête' : '', first);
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
    els.btnTest.disabled = isTransmitting;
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
els.btnTest.addEventListener('click', async () => {
    if (isTransmitting) return;
    try {
        await transmit('', TYPE_TEST);
    } catch (err) {
        console.error(err);
        isTransmitting = false;
        updateEmitButton();
        setStatus(els.emitStatus, 'Erreur audio : ' + (err.message || err), 'error');
    }
});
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
