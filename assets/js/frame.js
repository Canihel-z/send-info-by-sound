'use strict';

/* =========================================================================
 * Trame Echo-Link, commune à toutes les versions :
 *
 *   [taille : 1 octet ou plus] [message UTF-8] [contrôle CRC-16 : 2 octets]
 *
 * La taille n'a pas de limite : elle est écrite 7 bits par octet, et le bit
 * de poids fort de chaque octet dit s'il en reste un autre à lire
 * (1 octet jusqu'à 127, 2 octets jusqu'à 16 383, etc.).
 * ========================================================================= */

const frameEncoder = new TextEncoder();

function encodeLength(n) {
    const out = [];
    do {
        let b = n % 128;
        n = Math.floor(n / 128);
        if (n > 0) b |= 0x80;
        out.push(b);
    } while (n > 0);
    return out;
}

// Lecture progressive de la taille, octet par octet.
// Renvoie null tant qu'elle est incomplète, { len, head } une fois lue,
// ou { error: true } si elle est invalide.
function readLength(bytes) {
    let len = 0;
    let scale = 1;
    for (let i = 0; i < bytes.length; i++) {
        const b = bytes[i];
        len += (b & 0x7f) * scale;
        scale *= 128;
        if (!(b & 0x80)) return len >= 1 ? { len, head: i + 1 } : { error: true };
        if (i >= 4) return { error: true }; // plus de 34 milliards d'octets : du bruit
    }
    return null;
}

// CRC-16 CCITT : détecte bien mieux les erreurs qu'un CRC-8 sur les longs messages.
function crc16(bytes) {
    let crc = 0xffff;
    for (const b of bytes) {
        crc ^= b << 8;
        for (let i = 0; i < 8; i++) {
            crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
        }
    }
    return crc;
}

function buildFrame(text) {
    const payload = frameEncoder.encode(text);
    const head = encodeLength(payload.length);
    const frame = new Uint8Array(head.length + payload.length + 2);
    frame.set(head);
    frame.set(payload, head.length);
    const crc = crc16(frame.subarray(0, frame.length - 2));
    frame[frame.length - 2] = crc >> 8;
    frame[frame.length - 1] = crc & 0xff;
    return { frame, head: head.length };
}

// Taille totale de la trame pour un message de n octets
function frameLength(n) {
    return encodeLength(n).length + n + 2;
}

// Vérifie le contrôle d'une trame reçue (tableau d'octets).
function checkFrame(frame, head, len) {
    const end = head + len;
    return ((frame[end] << 8) | frame[end + 1]) === crc16(frame.slice(0, end));
}

// Minuteur : 75 s → « 1:15 »
function formatClock(seconds) {
    const s = Math.max(0, Math.floor(seconds));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function formatDuration(seconds) {
    const s = Math.max(1, Math.round(seconds));
    if (s < 60) return `${s} s`;
    const m = Math.floor(s / 60);
    const r = s % 60;
    return r ? `${m} min ${r} s` : `${m} min`;
}
