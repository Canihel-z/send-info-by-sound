'use strict';

/* =========================================================================
 * Messages reçus, commun à toutes les versions.
 * Le dernier message reste affiché ; quand un nouveau message commence
 * vraiment, l'ancien passe dans la liste « Messages précédents ».
 * ========================================================================= */

const inbox = {
    current: null, // { text, ok }

    set(text, ok) {
        this.current = { text, ok };
    },

    // Range le message affiché dans l'historique avant d'en recevoir un nouveau.
    archive() {
        if (!this.current || !this.current.text) return;
        const list = document.getElementById('history');
        const item = document.createElement('li');
        const text = document.createElement('p');
        text.className = 'history-text';
        text.textContent = this.current.text;
        const state = document.createElement('span');
        state.className = 'meta ' + (this.current.ok ? 'ok' : 'bad');
        state.textContent = this.current.ok ? 'Intact' : 'Altéré ou incomplet';
        item.append(text, state);
        list.prepend(item);
        document.getElementById('historyBlock').hidden = false;
        this.current = null;
    },
};
