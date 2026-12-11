'use strict';

/* =========================================================================
 * La bande de bits : composant commun à toutes les versions d'Echo-Link.
 * Chaque caractère est dessiné avec ses bits (plein pour 1, creux pour 0).
 * ========================================================================= */

const tapeEncoder = new TextEncoder();

function makeGlyph(bytes, label, isFrame) {
    const glyph = document.createElement('div');
    glyph.className = 'glyph' + (isFrame ? ' frame' : '');
    const row = document.createElement('div');
    row.className = 'bits';
    const bitEls = [];
    bytes.forEach((byte, bi) => {
        if (bi) {
            const gap = document.createElement('span');
            gap.className = 'byte-gap';
            row.append(gap);
        }
        for (let i = 7; i >= 0; i--) {
            const bit = document.createElement('span');
            bit.className = (byte >> i) & 1 ? 'bit one' : 'bit';
            row.append(bit);
            bitEls.push(bit);
        }
    });
    const caption = document.createElement('span');
    caption.className = 'glyph-label';
    caption.textContent = label;
    glyph.append(row, caption);
    return { glyph, bitEls };
}

function visibleChar(ch) {
    if (ch === ' ') return '␣';
    if (ch === '\n') return '↵';
    return ch;
}

// Au-delà, la bande n'affiche plus tout : des dizaines de milliers de bits
// ralentiraient la page sans rien apprendre de plus.
const TAPE_MAX_BYTES = 300;

function tapeMoreNote(text = 'La suite du message n\'est pas dessinée.') {
    const note = document.createElement('p');
    note.className = 'tape-more';
    note.textContent = text;
    return note;
}

// Dessine la trame complète : taille, un groupe par caractère, contrôle.
// head = nombre d'octets de la taille ; le contrôle occupe les 2 derniers.
function renderFrameTape(tapeEl, frame, text, head = 1) {
    tapeEl.textContent = '';
    tapeEl.classList.remove('corrupt');
    const all = [];
    let drawn = 0;
    const add = (bytes, label, isFrame) => {
        const { glyph, bitEls } = makeGlyph(bytes, label, isFrame);
        tapeEl.append(glyph);
        all.push(...bitEls);
        drawn += bytes.length;
    };
    add(Array.from(frame.subarray(0, head)), 'taille', true);
    let offset = head;
    let cut = false;
    for (const ch of text) {
        const n = tapeEncoder.encode(ch).length;
        if (drawn + n > TAPE_MAX_BYTES) { cut = true; break; }
        add(Array.from(frame.subarray(offset, offset + n)), visibleChar(ch), false);
        offset += n;
    }
    if (cut) {
        const rest = frame.length - 2 - offset;
        tapeEl.append(tapeMoreNote(`Et ${rest.toLocaleString('fr-FR')} octets de plus, qui ne sont pas dessinés.`));
    } else {
        add(Array.from(frame.subarray(frame.length - 2)), 'contrôle', true);
    }
    tapeEl._bits = all;
    tapeEl._played = 0;
}

function markPlayed(tapeEl, count) {
    const bits = tapeEl._bits || [];
    const end = Math.min(count, bits.length);
    for (let i = tapeEl._played || 0; i < end; i++) bits[i].classList.add('played');
    tapeEl._played = Math.max(tapeEl._played || 0, end);
}
