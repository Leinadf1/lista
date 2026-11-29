// NB: formato CommonJS (require/module.exports): Vercel carica /api/*.js
// come CommonJS a meno che package.json non abbia "type": "module".
const { createClient } = require('@vercel/kv');
const crypto = require('crypto');

// ============================================================
// CONFIG: fail-fast. Se manca una variabile essenziale, la funzione
// non parte affatto e il log su Vercel mostra ESATTAMENTE cosa manca.
// Meglio un errore chiaro all'avvio che un'app "funzionante" con
// segreti di riserva scritti nel codice e noti a chiunque lo legga.
// ============================================================
for (const requiredEnv of ['AUTH_SECRET', 'KV_REST_API_URL', 'KV_REST_API_TOKEN', 'GIST_RAW_URL', 'MASTER_PASSWORD']) {
    if (!process.env[requiredEnv]) throw new Error(`[CONFIG] Variabile d'ambiente mancante: ${requiredEnv}`);
}

// Client KV creato UNA volta a livello di modulo: viene riutilizzato nelle
// chiamate a caldo invece di ricrearlo a ogni richiesta.
const kv = createClient({ url: process.env.KV_REST_API_URL, token: process.env.KV_REST_API_TOKEN });

// ============================================================
// SICUREZZA
// ============================================================
const AUTH_SECRET = process.env.AUTH_SECRET;
const MAX_FAILED = 10;
const RATE_WINDOW = 300;
const SESSION_TTL_SECONDS = 48 * 60 * 60; // 48 ore

function hmac(s) { return crypto.createHmac('sha256', AUTH_SECRET).update(String(s)).digest(); }
function safePasswordCheck(input, list) {
    if (!input || !list || list.length === 0) return false;
    const h = hmac(input); let match = false;
    for (const p of list) { try { if (crypto.timingSafeEqual(h, hmac(p))) match = true; } catch {} }
    return match;
}
function sha256hex(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
function getClientIp(req) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string') return xff.split(',')[0].trim();
    return req.socket?.remoteAddress || 'unknown';
}

// ============================================================
// SESSIONE: lettura normalizzata del record su KV
// ============================================================
async function readSession(kv, sessionKey) {
    const raw = await kv.get(sessionKey);
    if (!raw) return null;
    if (typeof raw === 'object') return raw;
    if (typeof raw === 'string') {
        try { return JSON.parse(raw); } catch { return { deviceId: raw }; }
    }
    return null;
}

// ============================================================
// PARSER / BUILDER M3U
// ============================================================
function buildM3U(channel) {
    let out = '';
    out += `#EXTINF:-1 tvg-logo="${channel.logo}" group-title="${channel.group_title || 'EUROSPORT'}",${channel.name}\n`;
    out += `#KODIPROP:inputstream.adaptive.license_key=${channel.drm}\n`;
    out += channel.url + '\n';
    return out;
}

function parseM3U(content) {
    const lines = content.split('\n').map(l => l.trim());
    const channels = [];
    let current = { name: "", logo: "", group_title: "SKY", drm: "{}", url: "" };
    for (let line of lines) {
        if (line.startsWith('#KODIPROP:inputstream.adaptive.license_key=')) {
            const val = line.split('=')[1];
            if (val) {
                try { current.drm = JSON.stringify(JSON.parse(val)); }
                catch { const parts = val.split(':'); current.drm = parts.length === 2 ? JSON.stringify({ [parts[0].trim()]: parts[1].trim() }) : val; }
            }
        } else if (line.startsWith('#EXTINF:')) {
            const logo = line.match(/tvg-logo="([^"]+)"/i); const group = line.match(/group-title="([^"]+)"/i); const name = line.match(/,(.*)/);
            if (logo) current.logo = logo[1]; if (group) current.group_title = group[1]; if (name) current.name = name[1].trim();
        } else if (line.startsWith('http')) {
            current.url = line;
            if (current.name && current.url) channels.push({ ...current });
            current = { name: "", logo: "", group_title: "SKY", drm: "{}", url: "" };
        }
    }
    return channels;
}

function getExpiryTimestampFromUrl(url) { const match = url.match(/e~(\d+)/); return match ? parseInt(match[1]) * 1000 : null; }
function isChannelExpired(channel) { const exp = getExpiryTimestampFromUrl(channel.url); return exp ? Date.now() > exp : false; }
function normalizeChannelName(name) { return !name ? '' : name.toUpperCase().replace(/SKY/g, '').replace(/HD/g, '').replace(/[^A-Z0-9]/g, ''); }
function findBackupChannel(name, backupList) {
    const searchName = name.trim().toUpperCase(); const normSearchName = normalizeChannelName(name);
    return backupList.find(ch => ch.name.trim().toUpperCase() === searchName) || backupList.find(ch => normalizeChannelName(ch.name) === normSearchName);
}
function removeChannelsByName(m3uContent, namesSet) {
    const lines = m3uContent.split('\n'); const result = []; let skip = false;
    for (let line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith('#EXTINF:')) { const nameMatch = trimmed.match(/,(.*)/); const name = nameMatch ? nameMatch[1].trim().toUpperCase() : ''; if (namesSet.has(name)) { skip = true; continue; } }
        if (skip) { if (trimmed.startsWith('http')) skip = false; continue; }
        result.push(line);
    }
    return result.join('\n');
}
function splitM3UBlocks(content) {
    if (!content) return []; const lines = content.split('\n'); const blocks = []; let current = null;
    for (const line of lines) {
        const trimmed = line.trim(); if (!trimmed || trimmed.startsWith('#EXTM3U')) continue;
        if (trimmed.startsWith('#EXTINF:')) { if (current) blocks.push(current); current = [trimmed]; }
        else if (current) { current.push(trimmed); if (trimmed.startsWith('http')) { blocks.push(current); current = null; } }
    }
    if (current) blocks.push(current); return blocks;
}
function getBlockGroup(block) { if (!block || block.length === 0) return ''; const m = block[0].match(/group-title="([^"]+)"/i); return m ? m[1] : ''; }
function blocksToContent(blocks) { return blocks.map(b => b.join('\n')).join('\n\n'); }
function splitByGroup(content, groupName) {
    const blocks = splitM3UBlocks(content);
    return { matching: blocksToContent(blocks.filter(b => getBlockGroup(b) === groupName)), others: blocksToContent(blocks.filter(b => getBlockGroup(b) !== groupName)) };
}
function withCacheBust(url) { const sep = url.includes('?') ? '&' : '?'; return `${url}${sep}t=${Date.now()}&r=${Math.random().toString(36).slice(2)}`; }
const DAZN1_LOGO_FIXED = "https://nowtv-live.pages.dev/logos/dazn1.png?v=2";
function applyDazn1LogoOverride(content) { return !content ? content : content.replace(/(#EXTINF:[^\n]*?tvg-name="DAZN\s+1(?:\s[^"]*)?"[^\n]*?)tvg-logo="[^"]*"/gim, `$1tvg-logo="${DAZN1_LOGO_FIXED}"`); }

// ============================================================
// LEAK DETECTION: marca un canale con la password nell'URL (frammento)
// ============================================================
function tagChannelUrlWithPassword(content, targetName, password) {
    if (!content || !password || !targetName) return content;
    const target = targetName.toLowerCase().trim();
    const safePwd = encodeURIComponent(String(password));
    const lines = content.split('\n');
    let currentName = '';
    return lines.map(line => {
        const trimmed = line.trim();
        if (trimmed.startsWith('#EXTINF:')) {
            const m = trimmed.match(/,(.*)/);
            currentName = m ? m[1].trim().toLowerCase() : '';
            return line;
        }
        if (currentName === target && trimmed.startsWith('http')) {
            return `${line}#pwd=${safePwd}`;
        }
        return line;
    }).join('\n');
}

// ============================================================
// PROXY LOGIC
// ============================================================
const PROXY_CATEGORIES = ['serie bkt', 'laliga ea sports', 'serie a enilive', 'amichevoli', 'jupiler pro league', 'liga portugal betclic', 'nerozone', 'dazn nerozone'];
const NEROZONE_RELAY_URL = 'https://mandra-ua-relay.nowtvpages.workers.dev/';

function getChannelMeta(extinf) {
    const gm = extinf.match(/group-title="([^"]+)"/i);
    const nm = extinf.match(/,(.*)/);
    const group = gm ? gm[1] : '';
    const name = nm ? nm[1].trim() : '';
    const gN = group.toLowerCase().replace(/[\s\-_]/g, '');
    const nN = name.toLowerCase().replace(/[\s\-_]/g, '');
    const isDaznNeroZoneCategory = group.toLowerCase().trim() === 'dazn nerozone';
    return { group, name, gN, nN, isDaznNeroZoneCategory };
}

function shouldProxy(extinf, url) {
    const { group, gN, nN, isDaznNeroZoneCategory } = getChannelMeta(extinf);
    if (isDaznNeroZoneCategory) return true;

    const isDazn1ST = nN === 'dazn1' && (gN === 'st' || gN === 'daznst');
    const isDazn1Lineare = nN === 'dazn1' && gN === 'daznlineari';
    const isDaznSvizzeri = gN.includes('daznsvizzeri');
    const isDaznPrimeVideoDE = gN.includes('daznprimevideode');
    const isNeroZone = gN.includes('nerozone') || nN.includes('nerozone') || gN.includes('daznnero') || nN.includes('daznnero');
    const isDaznChannel = gN.includes('dazn') || nN.includes('dazn');
    const isProxyCategory = PROXY_CATEGORIES.includes(group.toLowerCase().trim());
    const alreadyProxied = url.includes('.workers.dev/');
    if (alreadyProxied || isDazn1ST) return false;
    return isProxyCategory || isNeroZone || (!isDazn1Lineare && !isDaznSvizzeri && !isDaznPrimeVideoDE && isDaznChannel);
}

function buildProxiedUrl(extinf, url, proxyUrl) {
    const { isDaznNeroZoneCategory } = getChannelMeta(extinf);
    if (isDaznNeroZoneCategory) {
        const hasRelay = url.includes('mandra-ua-relay.nowtvpages.workers.dev/');
        return hasRelay ? url : `${NEROZONE_RELAY_URL}${url}`;
    }
    if (!shouldProxy(extinf, url)) return url;
    return `${proxyUrl}${url}`;
}

function applyProxy(content, proxyUrl) {
    if (!proxyUrl || !content) return content;
    const lines = content.split('\n'); const out = []; let currentExtinf = null;
    for (const raw of lines) {
        const line = raw.trim();
        if (line.startsWith('#EXTINF:')) { currentExtinf = line; out.push(raw); continue; }
        if (line.startsWith('http')) {
            out.push(currentExtinf ? buildProxiedUrl(currentExtinf, line, proxyUrl) : raw);
            currentExtinf = null;
            continue;
        }
        out.push(raw);
    }
    return out.join('\n');
}

// ============================================================
// CACHE GIST SU KV + RETRY + FALLBACK + LOG Errori
// ============================================================
const GIST_CACHE_TTL = parseInt(process.env.GIST_CACHE_TTL || '60', 10); // secondi (configurabile da env)
const GIST_FALLBACK_TTL = 3600; // copia di emergenza valida 1 ora
const MAX_CACHEABLE_BYTES = 500 * 1024; // non cachiamo file oltre 500 KB
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Scarica un file gist con cache su KV: il primo utente lo scarica, tutti gli
// altri entro il TTL leggono la copia (1 comando KV invece di un download).
// Strategia di resilienza:
//   1) cache breve (TTL 60s di default)
//   2) download con retry (2 tentativi; su 429/5xx/rete si riprova, su 404 no)
//   3) se il download fallisce del tutto -> "copia di emergenza" dell'ultimo
//      contenuto valido (TTL 1h): GitHub in panne o rate-limitato NON rompe il sito
// Non lancia MAI eccezioni: ritorna il testo oppure null (con log del motivo).
async function fetchTextCached(url) {
    // NB: le chiavi di cache usano l'URL pulito, non quello con cache-bust
    const hash = sha256hex(url);
    const cacheKey = `gist:${hash}`;
    const fallbackKey = `gistfb:${hash}`;

    // 1) cache breve
    try {
        const cached = await kv.get(cacheKey);
        if (typeof cached === 'string' && cached.length > 0) return cached;
    } catch (e) { console.warn('[cache:get fallita]', url, e.message); }

    // 2) download con retry
    let text = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
        try {
            const res = await fetch(withCacheBust(url));
            if (res.ok) { text = await res.text(); break; }
            console.warn(`[fetch fallita] tentativo ${attempt}/2`, url, 'HTTP', res.status);
            if (res.status === 429) await sleep(1500 * attempt);      // rate limit: aspetta e riprova
            else if (res.status >= 500) await sleep(800);             // errore server: riprova
            else break;                                               // 404/403 ecc: inutile riprovare
        } catch (e) {
            console.warn(`[fetch errore] tentativo ${attempt}/2`, url, e.message);
            if (attempt < 2) await sleep(800);
        }
    }

    // 3) download fallito del tutto: servi l'ultima copia valida, se c'è
    if (text === null) {
        try {
            const fb = await kv.get(fallbackKey);
            if (typeof fb === 'string' && fb.length > 0) {
                console.warn('[fallback] servita ultima copia valida per', url);
                return fb;
            }
        } catch (e) {}
        return null;
    }

    // 4) salva cache breve + copia di emergenza
    if (text.length <= MAX_CACHEABLE_BYTES) {
        try { await kv.set(cacheKey, text, { ex: GIST_CACHE_TTL }); }
        catch (e) { console.warn('[cache:set fallita]', url, e.message); }
        try { await kv.set(fallbackKey, text, { ex: GIST_FALLBACK_TTL }); }
        catch (e) {}
    } else {
        console.warn('[cache skip: file troppo grande]', url, text.length, 'bytes');
    }
    return text;
}

const stripM3UHeader = (t) => t.replace(/^#EXTM3U\s*\n?/i, '').trim();

// ============================================================
// HANDLER PRINCIPALE
// ============================================================
module.exports = async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    res.setHeader('Access-Control-Allow-Origin', 'https://listaitnow.vercel.app');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-reload');

    if (req.method === 'OPTIONS') return res.status(200).end();
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    let body = {};
    try { const buffers = []; for await (const chunk of req) buffers.push(chunk); body = JSON.parse(Buffer.concat(buffers).toString() || '{}'); } catch { body = {}; }

    const psw = String(body.password || '').trim();
    const deviceId = String(body.deviceId || body.sessionId || '').trim();
    const action = String(body.action || 'access').trim();
    const clientSessionId = String(body.sessionId || '').trim(); // token di sessione rilasciato dal server
    if (!psw) return res.status(400).json({ error: 'Password mancante' });
    if (!deviceId) return res.status(400).json({ error: 'Identificativo dispositivo mancante' });

    const ip = getClientIp(req); const rlKey = `rl:getlist:${ip}`;
    const attempts = parseInt(await kv.get(rlKey) || '0', 10);
    if (attempts >= MAX_FAILED) return res.status(429).json({ error: 'Troppi tentativi falliti. Riprova più tardi.' });

    const proxyMioUrl   = process.env.PROXY_MIO;
    const proxySteUrl   = process.env.PROXY_STE;
    const proxyTerzoUrl = process.env.PROXY_TERZO;

    const listaPassMio   = (process.env.PASS_PROXY_MIO   || '').split(',').map(p => p.trim()).filter(p => p !== '');
    const listaPassSte   = (process.env.PASS_PROXY_STE   || '').split(',').map(p => p.trim()).filter(p => p !== '');
    const listaPassTerzo = (process.env.PASS_PROXY_TERZO || '').split(',').map(p => p.trim()).filter(p => p !== '');
    const masterPasswords = (process.env.MASTER_PASSWORD || '').split(',').map(p => p.trim()).filter(p => p !== '');

    if (!proxyMioUrl || !proxySteUrl || !proxyTerzoUrl) return res.status(500).json({ error: 'Configurazione server incompleta' });

    if (!safePasswordCheck(psw, masterPasswords)) {
        await kv.set(rlKey, String(attempts + 1), { ex: RATE_WINDOW });
        return res.status(401).json({ error: 'Password errata o non autorizzata' });
    }

    if (attempts > 0) await kv.del(rlKey);

    const phash = sha256hex(psw);
    const sessionKey = `sess:${phash}`;

    // ============================================================
    // LOGOUT ESPLICITO: sblocca subito la password per quel deviceId
    // ============================================================
    if (action === 'logout') {
        const session = await readSession(kv, sessionKey);
        // Rifiuta il logout di un client "stantio": se il token non corrisponde
        // a quello della sessione attiva, il chiamante non è il dispositivo in uso.
        if (session && session.sessionId && clientSessionId && session.sessionId !== clientSessionId) {
            return res.status(403).json({ error: 'Sessione non valida' });
        }
        if (!session || !session.deviceId || session.deviceId === deviceId) {
            await kv.del(sessionKey);
        }
        return res.status(200).json({ status: 'logged_out' });
    }
    // ============================================================
    // SBLOCCO MANUALE / FORZATO: libera la password su KV.
    // La successiva login genererà un NUOVO sessionId, quindi tutti
    // i vecchi client (con il token vecchio) verranno espulsi al primo heartbeat.
    // ============================================================
    if (action === 'force_unlock') {
        await kv.del(sessionKey);
        return res.status(200).json({ status: 'unlocked' });
    }
    // ============================================================
    // HEARTBEAT: validazione leggera della sessione, senza riscaricare la lista.
    // Il client la chiama periodicamente: se la password è stata sbloccata e
    // ri-effettuata altrove, il token qui non corrisponde e il client viene espulso.
    // ============================================================
    if (action === 'heartbeat') {
        const session = await readSession(kv, sessionKey);
        if (!session) return res.status(403).json({ error: 'Sessione scaduta. Effettua di nuovo il login.' });
        if (session.deviceId && session.deviceId !== deviceId) {
            return res.status(403).json({ error: 'Sessione attiva su un altro dispositivo.' });
        }
        if (session.sessionId && clientSessionId && session.sessionId !== clientSessionId) {
            return res.status(403).json({ error: 'Sessione presa in carico su un altro dispositivo.' });
        }
        // La sessione è ancora in uso: rinnova la finestra di 48h
        try { await kv.expire(sessionKey, SESSION_TTL_SECONDS); } catch (e) {}
        return res.status(200).json({ status: 'ok' });
    }
    // ============================================================
    // UNA SOLA SESSIONE VIVA PER PASSWORD (token + dispositivo)
    // ============================================================
    const session = await readSession(kv, sessionKey);

    if (session) {
        // Un client con un token diverso da quello attivo = vecchia sessione sostituita
        if (session.sessionId && clientSessionId && session.sessionId !== clientSessionId) {
            return res.status(403).json({ error: 'Sessione già attiva su un altro dispositivo. Usa "Sblocca password" per riprendere il controllo.' });
        }
        // Blocco per dispositivo (fallback per client senza token)
        if (session.deviceId && session.deviceId !== deviceId) {
            return res.status(403).json({ error: 'Password in uso su un altro dispositivo. Fai logout lì oppure attendi lo sblocco automatico dopo 48 ore.' });
        }
    }

    // Stesso dispositivo che rientra: riusa il token (i tab dello stesso browser restano validi).
    // Sessione nuova o presa in carico dopo unlock: token NUOVO -> i vecchi client muoiono.
    const sessionId = (session && session.deviceId === deviceId && session.sessionId)
        ? session.sessionId
        : crypto.randomBytes(16).toString('hex');

    await kv.set(sessionKey, { deviceId, sessionId, updatedAt: Date.now() }, { ex: SESSION_TTL_SECONDS });

    let proxyDaUsare = proxyMioUrl;
    if (safePasswordCheck(psw, listaPassSte)) {
        proxyDaUsare = proxySteUrl;
    } else if (safePasswordCheck(psw, listaPassTerzo)) {
        proxyDaUsare = proxyTerzoUrl;
    }

    if (!proxyDaUsare) return res.status(500).json({ error: 'Configurazione proxy mancante' });

    try {
        const gistBase = process.env.GIST_RAW_URL.replace(/\/[^\/]+$/, '');
        const daznBase = process.env.DAZN_GIST_ID ? `https://gist.githubusercontent.com/Leinadf1/${process.env.DAZN_GIST_ID}/raw` : null;

        // ============================================================
        // FETCH IN PARALLELO: tutti i gist scaricati insieme (Promise.all)
        // invece che uno dietro l'altro. fetchTextCached non lancia mai
        // eccezioni (ritorna testo o null), quindi Promise.all è sicuro:
        // un file che fallisce degrada solo il suo blocco, come prima.
        // ============================================================
        const [fileContent, skyRaw, backupRaw, sky3Raw, daznRaw, daznEventsRaw, swissRaw, bluesportRaw, primevideoRaw, nerozoneRaw, eurosportRsiRaw, dazn1Raw] = await Promise.all([
            fetchTextCached(process.env.GIST_RAW_URL),
            fetchTextCached(`${gistBase}/sky.m3u`),
            fetchTextCached(`${gistBase}/sky2.m3u`),
            fetchTextCached(`${gistBase}/sky3.m3u`),
            daznBase ? fetchTextCached(`${daznBase}/dazn.m3u`) : Promise.resolve(null),
            daznBase ? fetchTextCached(`${daznBase}/dazn_events.m3u`) : Promise.resolve(null),
            fetchTextCached(`${gistBase}/z_dazn_swiss.m3u`),
            fetchTextCached(`${gistBase}/z_bluesport.m3u`),
            fetchTextCached(`${gistBase}/z_primevideo.m3u`),
            fetchTextCached(`${gistBase}/z_dazn_nerozone.m3u`),
            fetchTextCached(`${gistBase}/z_eurosport-rsi.m3u`),
            fetchTextCached(`https://gist.githubusercontent.com/stefa-menne/607a5986fa5ddcf07639b79200a31aa4/raw/dazn1.m3u`)
        ]);

        // La lista principale è indispensabile: senza quella la risposta è inutile
        if (!fileContent) return res.status(500).json({ error: 'Lista principale non raggiungibile' });

        const baseChannels = parseM3U(fileContent);
        const skyChannels = skyRaw ? parseM3U(skyRaw) : [];
        const backupChannels = backupRaw ? parseM3U(backupRaw) : [];
        const sky3Channels = sky3Raw ? parseM3U(sky3Raw) : [];

        const daznContent = daznRaw ? stripM3UHeader(daznRaw) : "";
        const daznEventsContent = daznEventsRaw ? stripM3UHeader(daznEventsRaw) : "";

        let daznSwissContent = "", comotvContent = "";
        if (swissRaw) { const s = splitByGroup(stripM3UHeader(swissRaw), "Como TV"); comotvContent = s.matching; daznSwissContent = s.others; }

        let bluesportContent = bluesportRaw ? stripM3UHeader(bluesportRaw) : "";
        bluesportContent = tagChannelUrlWithPassword(bluesportContent, 'Blue Sport 1 Live', psw);
        const primevideoContent = primevideoRaw ? stripM3UHeader(primevideoRaw) : "";
        const nerozoneContent = nerozoneRaw ? stripM3UHeader(nerozoneRaw) : "";
        const eurosportRsiContent = eurosportRsiRaw ? stripM3UHeader(eurosportRsiRaw) : "";
        const dazn1Content = dazn1Raw ? stripM3UHeader(dazn1Raw) : "";

        const primevideoSplit = splitByGroup(primevideoContent, "DAZN PRIMEVIDEO DE");
        const dazn1SplitST = splitByGroup(dazn1Content, "DAZN ST");
        const dazn1SplitEventi = splitByGroup(dazn1SplitST.others, "DAZN Eventi");

        const F = {
            dazn: applyDazn1LogoOverride(daznContent), daznEvents: applyDazn1LogoOverride(daznEventsContent), d1ST: applyDazn1LogoOverride(dazn1SplitST.matching),
            d1Ev: applyDazn1LogoOverride(dazn1SplitEventi.matching), d1Rest: applyDazn1LogoOverride(dazn1SplitEventi.others), pvDE: applyDazn1LogoOverride(primevideoSplit.matching),
            pvOther: applyDazn1LogoOverride(primevideoSplit.others), swiss: applyDazn1LogoOverride(daznSwissContent), como: applyDazn1LogoOverride(comotvContent)
        };

        // ============================================================
        // CASCATA SCADENZA: SKY -> SKY2 -> SKY3 -> BASE
        // ============================================================
        let finalSkyChannels = skyChannels.map(ch => {
            if (isChannelExpired(ch)) {
                const b1 = findBackupChannel(ch.name, backupChannels);
                if (b1 && !isChannelExpired(b1)) return { ...ch, url: b1.url, drm: b1.drm };

                const b3 = findBackupChannel(ch.name, sky3Channels);
                if (b3 && !isChannelExpired(b3)) return { ...ch, url: b3.url, drm: b3.drm };

                const b2 = findBackupChannel(ch.name, baseChannels);
                if (b2 && !isChannelExpired(b2)) return { ...ch, url: b2.url, drm: b2.drm };
            }
            return ch;
        });

        backupChannels.forEach(ch => {
            const exists = finalSkyChannels.find(c => normalizeChannelName(c.name) === normalizeChannelName(ch.name));
            if (!exists) {
                if (isChannelExpired(ch)) {
                    const b3 = findBackupChannel(ch.name, sky3Channels);
                    if (b3 && !isChannelExpired(b3)) {
                        finalSkyChannels.push({ ...ch, url: b3.url, drm: b3.drm });
                        return;
                    }
                    const b2 = findBackupChannel(ch.name, baseChannels);
                    if (b2 && !isChannelExpired(b2)) {
                        finalSkyChannels.push({ ...ch, url: b2.url, drm: b2.drm });
                        return;
                    }
                }
                finalSkyChannels.push(ch);
            }
        });

        sky3Channels.forEach(ch => {
            const exists = finalSkyChannels.find(c => normalizeChannelName(c.name) === normalizeChannelName(ch.name));
            if (!exists) {
                if (isChannelExpired(ch)) {
                    const b2 = findBackupChannel(ch.name, baseChannels);
                    if (b2 && !isChannelExpired(b2)) {
                        finalSkyChannels.push({ ...ch, url: b2.url, drm: b2.drm });
                        return;
                    }
                }
                finalSkyChannels.push(ch);
            }
        });

        const skyNamesSet = new Set(finalSkyChannels.map(ch => ch.name.toUpperCase()));
        const baseContentFiltered = removeChannelsByName(fileContent, skyNamesSet);

        let finalContent = "#EXTM3U\n";
        if (finalSkyChannels.length > 0) finalContent += finalSkyChannels.map(buildM3U).join('\n') + "\n";
        if (baseContentFiltered.trim().length > 0) finalContent += baseContentFiltered + "\n";
        for (const blocco of [F.dazn, F.daznEvents, F.d1Ev, F.pvDE, nerozoneContent, F.swiss, F.pvOther, bluesportContent, eurosportRsiContent, F.d1Rest, F.como]) {
            if (blocco) finalContent = finalContent.trimEnd() + "\n" + blocco;
        }

        const f1OnlyPasswords = (process.env.F1_ONLY_PASSWORD || "").split(',').map(p => p.trim().toLowerCase());
        if (f1OnlyPasswords.includes(psw.toLowerCase())) {
            const f1FromSky = finalSkyChannels.find(c => normalizeChannelName(c.name).includes("SPORTF1") || c.name.toUpperCase().includes("SKY SPORT F1"));
            if (f1FromSky) {
                let filtered = "#EXTM3U\n" + buildM3U(f1FromSky);
                const proxied = applyProxy(filtered, proxyDaUsare);
                const encoded = Buffer.from(proxied, 'utf-8').toString('base64');
                return res.status(200).json({ m3u: encoded, sessionId });
            }
        }

        const proxied = applyProxy(finalContent, proxyDaUsare);
        const encoded = Buffer.from(proxied, 'utf-8').toString('base64');
        return res.status(200).json({ m3u: encoded, sessionId });

    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "Errore caricamento liste" });
    }
}
