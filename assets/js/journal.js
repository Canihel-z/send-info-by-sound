'use strict';

/* =========================================================================
 * Schéma du carnet de bord : le même message envoyé sur une seule piste
 * (version 1, monoplexage) puis découpé sur quatre canaux joués en même
 * temps (version 2, multiplexage). Dessiné avec la bande de bits (tape.js).
 * ========================================================================= */
(function () {
    const SAMPLE = 'Salut !';
    const CHANNELS = 4;
    const BIT_S = 0.1; // 100 ms par bit, comme la version 1

    const chars = [...SAMPLE];
    const bitsOf = (part) => part.reduce((n, ch) => n + tapeEncoder.encode(ch).length * 8, 0);
    const seconds = (s) => s.toLocaleString('fr-FR', { maximumFractionDigits: 1 }) + ' s';

    function lane(name, part) {
        const row = document.createElement('div');
        row.className = 'lane';
        const label = document.createElement('span');
        label.className = 'lane-name';
        label.textContent = name;
        const tape = document.createElement('div');
        tape.className = 'tape lane-tape';
        part.forEach((ch) => {
            const { glyph, bitEls } = makeGlyph(Array.from(tapeEncoder.encode(ch)), visibleChar(ch), false);
            bitEls.forEach((b) => b.classList.add('played'));
            tape.append(glyph);
        });
        row.append(label, tape);
        return row;
    }

    // Version 1 : une seule piste, les bits à la suite.
    const mono = document.getElementById('compareMono');
    const monoBits = bitsOf(chars);
    mono.append(lane('Une paire', chars));
    document.getElementById('compareMonoCaption').textContent =
        `Une seule piste : ${monoBits} bits joués l'un après l'autre, soit ${seconds(monoBits * BIT_S)}.`;

    // Version 2 : le message découpé en parties, une par canal.
    const multi = document.getElementById('compareMulti');
    const size = Math.ceil(chars.length / CHANNELS);
    let longest = 0;
    for (let c = 0; c < CHANNELS; c++) {
        const part = chars.slice(c * size, (c + 1) * size);
        longest = Math.max(longest, bitsOf(part));
        multi.append(lane(`Canal ${c + 1}`, part));
    }
    document.getElementById('compareMultiCaption').textContent =
        `${CHANNELS} canaux joués en même temps : ${longest} bits au plus par canal, soit ${seconds(longest * BIT_S)}.`;
})();
