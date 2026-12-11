'use strict';

/* =========================================================================
 * Correction d'erreurs Reed-Solomon sur GF(256).
 *
 * Pour k octets de données, l'émetteur ajoute nsym octets de parité.
 * Le récepteur peut alors réparer :
 *   - jusqu'à nsym / 2 octets faux dont il ne sait pas où ils sont,
 *   - ou jusqu'à nsym octets « douteux » qu'il a repérés lui-même
 *     (des effacements : ici, les octets dont un bit a été mal entendu),
 *   - ou un mélange : 2 × faux + douteux ≤ nsym.
 *
 * Polynôme primitif 0x11d, générateur α = 2 (le code « classique » des QR
 * codes et des CD). Algorithmes : syndromes, Berlekamp-Massey, Chien, Forney.
 * ========================================================================= */

const RS = (() => {
    const EXP = new Uint8Array(512);
    const LOG = new Uint8Array(256);
    let x = 1;
    for (let i = 0; i < 255; i++) {
        EXP[i] = x;
        LOG[x] = i;
        x <<= 1;
        if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];

    const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);
    const div = (a, b) => {
        if (!b) throw new Error('division par zéro');
        return a ? EXP[(LOG[a] + 255 - LOG[b]) % 255] : 0;
    };
    const pow = (a, p) => EXP[(((LOG[a] * p) % 255) + 255) % 255];
    const inv = (a) => EXP[255 - LOG[a]];

    // Polynômes : tableaux, coefficient de plus haut degré en premier.
    const polyScale = (p, s) => p.map((c) => mul(c, s));
    const polyAdd = (p, q) => {
        const r = new Array(Math.max(p.length, q.length)).fill(0);
        for (let i = 0; i < p.length; i++) r[i + r.length - p.length] = p[i];
        for (let i = 0; i < q.length; i++) r[i + r.length - q.length] ^= q[i];
        return r;
    };
    const polyMul = (p, q) => {
        const r = new Array(p.length + q.length - 1).fill(0);
        for (let j = 0; j < q.length; j++) {
            for (let i = 0; i < p.length; i++) r[i + j] ^= mul(p[i], q[j]);
        }
        return r;
    };
    const polyEval = (p, v) => {
        let y = p[0];
        for (let i = 1; i < p.length; i++) y = mul(y, v) ^ p[i];
        return y;
    };

    const generators = new Map();
    function generator(nsym) {
        if (!generators.has(nsym)) {
            let g = [1];
            for (let i = 0; i < nsym; i++) g = polyMul(g, [1, pow(2, i)]);
            generators.set(nsym, g);
        }
        return generators.get(nsym);
    }

    function encode(data, nsym) {
        if (data.length + nsym > 255) throw new Error('bloc trop long');
        const gen = generator(nsym);
        const out = new Array(data.length + nsym).fill(0);
        for (let i = 0; i < data.length; i++) out[i] = data[i];
        for (let i = 0; i < data.length; i++) {
            const coef = out[i];
            if (coef) for (let j = 1; j < gen.length; j++) out[i + j] ^= mul(gen[j], coef);
        }
        for (let i = 0; i < data.length; i++) out[i] = data[i];
        return out;
    }

    function syndromes(msg, nsym) {
        const s = [0];
        for (let i = 0; i < nsym; i++) s.push(polyEval(msg, pow(2, i)));
        return s;
    }

    function forneySyndromes(synd, pos, n) {
        const fsynd = synd.slice(1);
        for (const p of pos) {
            const v = pow(2, n - 1 - p);
            for (let j = 0; j < fsynd.length - 1; j++) fsynd[j] = mul(fsynd[j], v) ^ fsynd[j + 1];
        }
        return fsynd;
    }

    function errorLocator(synd, nsym, eraseCount) {
        let errLoc = [1];
        let oldLoc = [1];
        const shift = synd.length > nsym ? synd.length - nsym : 0;
        for (let i = 0; i < nsym - eraseCount; i++) {
            const K = i + shift;
            let delta = synd[K];
            for (let j = 1; j < errLoc.length; j++) delta ^= mul(errLoc[errLoc.length - 1 - j], synd[K - j]);
            oldLoc = oldLoc.concat([0]);
            if (delta) {
                if (oldLoc.length > errLoc.length) {
                    const newLoc = polyScale(oldLoc, delta);
                    oldLoc = polyScale(errLoc, inv(delta));
                    errLoc = newLoc;
                }
                errLoc = polyAdd(errLoc, polyScale(oldLoc, delta));
            }
        }
        while (errLoc.length && errLoc[0] === 0) errLoc.shift();
        const errs = errLoc.length - 1;
        if ((errs - eraseCount) * 2 + eraseCount > nsym) return null;
        return errLoc;
    }

    function findErrors(errLocRev, n) {
        const errs = errLocRev.length - 1;
        const pos = [];
        for (let i = 0; i < n; i++) {
            if (polyEval(errLocRev, pow(2, i)) === 0) pos.push(n - 1 - i);
        }
        return pos.length === errs ? pos : null;
    }

    function correctErrata(msg, synd, errPos) {
        const coefPos = errPos.map((p) => msg.length - 1 - p);
        let errLoc = [1];
        for (const c of coefPos) errLoc = polyMul(errLoc, polyAdd([1], [pow(2, c), 0]));
        // Évaluateur d'erreurs : (S × Λ) mod x^(ν+1)
        const prod = polyMul(synd.slice().reverse(), errLoc);
        const errEval = prod.slice(prod.length - errLoc.length).reverse();
        const X = coefPos.map((c) => pow(2, -(255 - c)));
        const E = new Array(msg.length).fill(0);
        for (let i = 0; i < X.length; i++) {
            const XiInv = inv(X[i]);
            let prime = 1;
            for (let j = 0; j < X.length; j++) if (j !== i) prime = mul(prime, 1 ^ mul(XiInv, X[j]));
            if (prime === 0) return null;
            const y = mul(X[i], polyEval(errEval.slice().reverse(), XiInv));
            E[errPos[i]] = div(y, prime);
        }
        return polyAdd(msg, E);
    }

    // Renvoie { data, corrected: [positions réparées] } ou null si irréparable.
    function decode(codeword, nsym, erasures = []) {
        if (erasures.length > nsym) return null;
        const msg = Array.from(codeword);
        for (const p of erasures) msg[p] = 0;
        const synd = syndromes(msg, nsym);
        if (Math.max(...synd) === 0) {
            const corrected = erasures.filter((p) => codeword[p] !== msg[p]);
            return { data: msg.slice(0, msg.length - nsym), corrected };
        }
        const fsynd = forneySyndromes(synd, erasures, msg.length);
        const errLoc = errorLocator(fsynd, nsym, erasures.length);
        if (!errLoc) return null;
        const errPos = findErrors(errLoc.slice().reverse(), msg.length);
        if (!errPos) return null;
        const fixed = correctErrata(msg, synd, erasures.concat(errPos));
        if (!fixed || Math.max(...syndromes(fixed, nsym)) !== 0) return null;
        const corrected = [];
        for (let i = 0; i < fixed.length; i++) if (fixed[i] !== codeword[i]) corrected.push(i);
        return { data: fixed.slice(0, fixed.length - nsym), corrected };
    }

    return { encode, decode };
})();

if (typeof module !== 'undefined') module.exports = RS;
