# Echo-Link

Le projet est inspiré d'Aywen, un youtubeur qui m'inspire beaucoup par ses projets et par son parcours.

Echo-Link est une application web qui envoie un message texte d'un appareil à un autre **uniquement par le son**.
L'émetteur transforme le texte en bits, joués sous forme de fréquences ; le récepteur les capte au micro et reconstruit le message (décodage).

## Versions

| Version | Adresse | État |
|---------|---------|------|
| Version 1 : monoplexage | `/` | En ligne. Une seule paire de fréquences, bit après bit. |
| Version 2 : multiplexage | `/v2/` | En ligne. Plusieurs paires de fréquences jouées en même temps. |

Le tout premier prototype est conservé sur la branche [`v1`](https://github.com/Canihel-z/send-info-by-sound/tree/v1).

## Structure

```
index.html                 Version 1 et carnet de bord
v2/index.html              Version 2 et son fonctionnement
assets/css/echo-link.css   Styles communs à toutes les versions
assets/js/frame.js         Trame (taille, contrôle), commune à toutes les versions
assets/js/tape.js          Bande de bits, commune à toutes les versions
assets/js/inbox.js         Messages reçus et historique, communs
assets/js/v1-monoplex.js   Émission et réception de la version 1
assets/js/v2-multiplex.js  Émission et réception de la version 2
assets/js/fec.js           Correction d'erreurs Reed-Solomon (version 2)
assets/js/journal.js       Schéma du carnet de bord
```

## Utilisation (version 1)

1. Sur l'appareil récepteur : cliquer sur **Écouter** (autoriser le micro).
2. Sur l'appareil émetteur : écrire le message et cliquer sur **Envoyer** (ou `Ctrl + Entrée`).
3. Le texte s'affiche au fur et à mesure côté récepteur, avec un indicateur d'intégrité. Il reste affiché après la réception.

Deux modes sont disponibles, et le récepteur détecte automatiquement celui qui est utilisé :

| Mode | Préambule | Bit 0 | Bit 1 | Remarque |
|------|-----------|-------|-------|----------|
| Ultrason | 17 000 Hz | 17 800 Hz | 18 600 Hz | Quasi inaudible, dépend du matériel |
| Audible | 2 400 Hz | 3 200 Hz | 4 000 Hz | Fonctionne partout |

> Le micro nécessite HTTPS (ou `localhost`). Gardez la page du récepteur au premier plan pendant la réception.

## Protocole de la version 1

```
[préambule 400 ms] [taille : 1 octet ou plus] [message UTF-8, sans limite] [CRC-16 : 2 octets]
```

- Modulation FSK, 100 ms par bit (environ 0,8 s par caractère simple).
- La taille s'écrit 7 bits par octet : 1 octet jusqu'à 127, 2 jusqu'à 16 383, etc. Pas de limite de longueur.
- Le récepteur cadence la lecture sur l'horloge du son.
- Le message reçu reste affiché ; les précédents sont gardés dans une liste.
- La fin du préambule sert de top de synchronisation : chaque bit est lu en son milieu.
- Le texte est encodé en UTF-8 : accents, symboles et emoji sont pris en charge.
- Le CRC-16 indique si le message reçu est intact.

## Protocole de la version 2

```
[annonce 300 ms]
puis, réparti à tour de rôle sur les canaux (octet i → canal i mod N) :
[en-tête : type 1 octet + taille 4 octets | réparation 6 octets]
[bloc 1 : jusqu'à 200 octets de message | réparation ~20 %]
[bloc 2 …]          (le message se termine par un CRC-16 de 2 octets)
```

| Mode | Canaux | Annonce | Canal 1 (bit 0 / bit 1) | Canal suivant |
|------|--------|---------|-------------------------|---------------|
| Ultrason | 4 | 16 600 Hz | 17 200 / 17 400 Hz | + 400 Hz |
| Audible | 8 | 2 000 Hz | 2 600 / 2 800 Hz | + 400 Hz |

**Correction d'erreurs** (`assets/js/fec.js`) : code de Reed-Solomon sur GF(256), comme les QR codes.
- Avec 2n octets de réparation, un bloc supporte n octets faux inconnus, ou 2n octets signalés comme douteux.
- Un octet est douteux si l'un de ses bits avait un écart 0/1 inférieur à 4 dB. Le récepteur essaie d'abord sans, puis avec ces octets signalés.
- Réparation par bloc : max(8, 2 × ⌈k / 10⌉) octets pour k octets de message. L'en-tête a 6 octets de réparation.
- Le CRC-16 final attrape les rares « réparations » fausses quand un bloc dépasse sa capacité.

**Entrelacement** : un canal faible n'abîme qu'un octet sur N, réparti dans tous les blocs, ce que la réparation sait corriger. Le texte arrive aussi dans l'ordre.

**Test des canaux** : le bouton « Tester les canaux » envoie un motif de 160 octets connu des deux côtés. Le récepteur compare bit à bit et affiche, pour chaque canal, la part de bits faux, l'écart 0/1 moyen et un état (bon < 1 %, fragile < 5 %, mauvais). Après chaque message normal, le récepteur indique aussi combien d'octets il a réparés et sur quels canaux.

**Réception**
- 50 ms par bit sur chaque canal. Le volume est partagé entre les canaux ; l'annonce, jouée seule, est à plein volume.
- Top de départ : l'instant où l'annonce a perdu la moitié de sa force (−6 dB).
- Chaque bit est lu en moyennant les mesures sur ± 10 ms autour de son milieu.
- L'en-tête réparé donne le type, la taille, donc la durée exacte (minuteur).
- Un faux départ est ignoré : écart 0/1 moyen inférieur à 5 dB, ou en-tête irréparable.
- Le récepteur cadence la lecture sur l'horloge audio, pas sur celle du navigateur.
