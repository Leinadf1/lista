import { createClient } from '@vercel/kv';
import crypto from 'crypto';

// ============================================================
// SICUREZZA
// ============================================================
const AUTH_SECRET = process.env.AUTH_SECRET || 'CHANGE_ME_IN_VERCEL_ENV';
const MAX_FAILED = 10;
const RATE_WINDOW = 300;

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

// ============================================================
// CANALI BLOCCATI: rimossi dalla lista finale prima dell'invio
// Estendibile via env BLOCKED_CHANNELS="nome1,nome2" (separati da virgola)
// Il confronto usa normalizeChannelName, quindi "Sky Cinema Illumination HD"
// e varianti simili vengono rimosse lo stesso.
// ============================================================
const BLOCKED_CHANNELS = (process.env.BLOCKED_CHANNELS || 'SKY CINEMA ILLUMINATION')
    .split(',').map(p => p.trim()).filter(p => p !== '');
function removeChannelsByNormalized(m3uContent, normSet) {
    if (!m3uContent || !normSet || normSet.size === 0) return m3uContent;
    const lines = m3uContent.split('\n'); const result = []; let skip = false;
    for (let line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith('#EXTINF:')) {
            const m = trimmed.match(/,(.*)/);
            const norm = normalizeChannelName(m ? m[1] : '');
            skip = normSet.has(norm);
        }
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
function forceGroupDaznST(content) {
    if (!content) return content;
    return content.split('\n').map(line => {
        if (!line.trim().startsWith('#EXTINF:')) return line;
        if (/group-title="[^"]*"/i.test(line)) {
            return line.replace(/group-title="[^"]*"/i, 'group-title="DAZN ST"');
        }
        const commaIdx = line.indexOf(',');
        if (commaIdx !== -1) {
            return `${line.slice(0, commaIdx)} group-title="DAZN ST"${line.slice(commaIdx)}`;
        }
        return `${line} group-title="DAZN ST"`;
    }).join('\n');
}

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
const PROXY_CATEGORIES = ['serie bkt', 'laliga ea sports', 'serie a enilive', 'amichevoli', 'nerozone', 'dazn nerozone'];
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
// HANDLER PRINCIPALE
// ============================================================
export default async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    res.setHeader('Access-Control-Allow-Origin', 'https://listaitnow.vercel.app');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-heartbeat, x-reload');

    if (req.method === 'OPTIONS') return res.status(200).end();
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    let body = {};
    try { const buffers = []; for await (const chunk of req) buffers.push(chunk); body = JSON.parse(Buffer.concat(buffers).toString() || '{}'); } catch { body = {}; }

    const psw = String(body.password || '').trim();
    const sessionId = String(body.sessionId || 'unknown');
    if (!psw) return res.status(400).json({ error: 'Password mancante' });

    const kv = createClient({ url: process.env.KV_REST_API_URL, token: process.env.KV_REST_API_TOKEN });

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

    let proxyDaUsare = proxyMioUrl;
    if (safePasswordCheck(psw, listaPassSte)) {
        proxyDaUsare = proxySteUrl;
    } else if (safePasswordCheck(psw, listaPassTerzo)) {
        proxyDaUsare = proxyTerzoUrl;
    }

    if (!proxyDaUsare) return res.status(500).json({ error: 'Configurazione proxy mancante' });

    const phash = sha256hex(psw);
    const sessionKey = `sess:${phash}`;

    // ============================================================
    // GESTIONE HEARTBEAT E SESSIONE UNIVOCA (PRIMA SESSIONE VINCE)
    // ============================================================
    if (req.headers['x-heartbeat'] === 'true') {
        const activeSessionId = await kv.get(sessionKey);

        if (!activeSessionId) {
            await kv.set(sessionKey, sessionId, { ex: 30 });
            return res.status(200).json({ status: 'ok' });
        }

        if (activeSessionId !== sessionId) {
            return res.status(401).json({ error: 'Sessione già attiva su un altro dispositivo' });
        }

        await kv.set(sessionKey, sessionId, { ex: 30 });
        return res.status(200).json({ status: 'ok' });
    }

    // Login iniziale o aggiornamento playlist:
    // Se c'è già una sessione attiva con un ID diverso, blocca il nuovo accesso
    const existingSessionId = await kv.get(sessionKey);
    if (existingSessionId && existingSessionId !== sessionId) {
        return res.status(403).json({ error: 'Sessione già attiva' });
    }

    await kv.set(sessionKey, sessionId, { ex: 30 });

    try {
        const gistBase = process.env.GIST_RAW_URL.replace(/\/[^\/]+$/, '');
        const githubResponse = await fetch(withCacheBust(process.env.GIST_RAW_URL));
        const fileContent = await githubResponse.text();
        const baseChannels = parseM3U(fileContent);

        let skyChannels = [];
        try { const r = await fetch(withCacheBust(`${gistBase}/sky.m3u`)); if (r.ok) skyChannels = parseM3U(await r.text()); } catch (e) {}
        let backupChannels = [];
        try { const r = await fetch(withCacheBust(`${gistBase}/sky2.m3u`)); if (r.ok) backupChannels = parseM3U(await r.text()); } catch (e) {}
        let sky3Channels = [];
        try { const r = await fetch(withCacheBust(`${gistBase}/sky3.m3u`)); if (r.ok) sky3Channels = parseM3U(await r.text()); } catch (e) {}

        let daznContent = "";
        try { const id = process.env.DAZN_GIST_ID; if (id) { const r = await fetch(withCacheBust(`https://gist.githubusercontent.com/Leinadf1/${id}/raw/dazn.m3u`)); if (r.ok) daznContent = (await r.text()).replace(/^#EXTM3U\s*\n?/i, '').trim(); } } catch (e) {}
        let daznEventsContent = "";
        try { const id = process.env.DAZN_GIST_ID; if (id) { const r = await fetch(withCacheBust(`https://gist.githubusercontent.com/Leinadf1/${id}/raw/dazn_events.m3u`)); if (r.ok) daznEventsContent = (await r.text()).replace(/^#EXTM3U\s*\n?/i, '').trim(); } } catch (e) {}

        let daznSwissContent = "", comotvContent = "";
        try { const r = await fetch(withCacheBust(`${gistBase}/z_dazn_swiss.m3u`)); if (r.ok) { const raw = (await r.text()).replace(/^#EXTM3U\s*\n?/i, '').trim(); const s = splitByGroup(raw, "Como TV"); comotvContent = s.matching; daznSwissContent = s.others; } } catch (e) {}

        let bluesportContent = "";
        try { const r = await fetch(withCacheBust(`${gistBase}/z_bluesport.m3u`)); if (r.ok) bluesportContent = (await r.text()).replace(/^#EXTM3U\s*\n?/i, '').trim(); } catch (e) {}
        bluesportContent = tagChannelUrlWithPassword(bluesportContent, 'Blue Sport 1 Live', psw);
        let primevideoContent = "";
        try { const r = await fetch(withCacheBust(`${gistBase}/z_primevideo.m3u`)); if (r.ok) primevideoContent = (await r.text()).replace(/^#EXTM3U\s*\n?/i, '').trim(); } catch (e) {}
        let nerozoneContent = "";
        try { const r = await fetch(withCacheBust(`${gistBase}/z_dazn_nerozone.m3u`)); if (r.ok) nerozoneContent = (await r.text()).replace(/^#EXTM3U\s*\n?/i, '').trim(); } catch (e) {}
        let eurosportRsiContent = "";
        try { const r = await fetch(withCacheBust(`${gistBase}/z_eurosport-rsi.m3u`)); if (r.ok) eurosportRsiContent = (await r.text()).replace(/^#EXTM3U\s*\n?/i, '').trim(); } catch (e) {}

        // ============================================================
        // GIST STEF (DAZN ST) - con log diagnostico e fallback
        // ============================================================
        let dazn1Content = "";
        try {
            const stefGistId = (process.env.GISTSTEF_ID || '').trim();
            if (!stefGistId) {
                console.error('[stef] GISTSTEF_ID non impostata: blocco DAZN ST saltato');
            } else {
                const stefUrl = `https://gist.githubusercontent.com/stefa-menne/${stefGistId}/raw/dazn.m3u`;
                const r = await fetch(withCacheBust(stefUrl));
                console.log('[stef] GET', stefUrl, '->', r.status);
                if (!r.ok) {
                    // Fallback: se il gist ha un solo file, /raw senza nome file funziona
                    const r2 = await fetch(withCacheBust(`https://gist.githubusercontent.com/stefa-menne/${stefGistId}/raw`));
                    console.log('[stef] fallback /raw ->', r2.status);
                    if (r2.ok) {
                        const txt2 = await r2.text();
                        if (txt2.includes('#EXTINF')) dazn1Content = txt2.replace(/^#EXTM3U\s*\n?/i, '').trim();
                        else console.error('[stef] fallback: risposta senza #EXTINF');
                    }
                } else {
                    const txt = await r.text();
                    const n = (txt.match(/#EXTINF/g) || []).length;
                    console.log('[stef] bytes:', txt.length, 'canali EXTINF:', n);
                    if (txt.includes('#EXTINF')) {
                        dazn1Content = txt.replace(/^#EXTM3U\s*\n?/i, '').trim();
                    } else {
                        console.error('[stef] risposta 200 ma senza #EXTINF (contenuto non valido)');
                    }
                }
            }
        } catch (e) { console.error('[stef] fetch error:', e); }

        const primevideoSplit = splitByGroup(primevideoContent, "DAZN PRIMEVIDEO DE");
        const dazn1STBlock = applyDazn1LogoOverride(forceGroupDaznST(dazn1Content));
        console.log('[stef] canali DAZN ST processati:', (dazn1STBlock.match(/#EXTINF/g) || []).length);

        const F = {
            dazn: applyDazn1LogoOverride(daznContent), daznEvents: applyDazn1LogoOverride(daznEventsContent), d1ST: dazn1STBlock,
            d1Ev: "", d1Rest: "", pvDE: applyDazn1LogoOverride(primevideoSplit.matching),
            pvOther: applyDazn1LogoOverride(primevideoSplit.others), swiss: applyDazn1LogoOverride(daznSwissContent), como: applyDazn1LogoOverride(comotvContent)
        };

        // ============================================================
        // CASCATA SCADENZA: SKY -> SKY2 -> SKY3 -> BASE
        // ============================================================
        let finalSkyChannels = skyChannels.map(ch => {
            if (isChannelExpired(ch)) {
                const b1 = findBackupChannel(ch.name, backupChannels); // sky2
                if (b1 && !isChannelExpired(b1)) return { ...ch, url: b1.url, drm: b1.drm };

                const b3 = findBackupChannel(ch.name, sky3Channels); // sky3
                if (b3 && !isChannelExpired(b3)) return { ...ch, url: b3.url, drm: b3.drm };

                const b2 = findBackupChannel(ch.name, baseChannels); // base
                if (b2 && !isChannelExpired(b2)) return { ...ch, url: b2.url, drm: b2.drm };
            }
            return ch;
        });

        // Aggiunge canali mancanti da sky2 (se scaduti, controlla sky3 e poi base)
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

        // Aggiunge canali mancanti da sky3 (se scaduti, controlla base)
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
        for (const blocco of [F.dazn, F.daznEvents, F.d1ST, F.pvDE, nerozoneContent, F.swiss, F.pvOther, bluesportContent, eurosportRsiContent, F.como]) {
            if (blocco) finalContent = finalContent.trimEnd() + "\n" + blocco;
        }

        // ============================================================
        // RIMOZIONE CANALI BLOCCATI (es. Sky Cinema Illumination)
        // ============================================================
        let bloccatiRimossi = [];
        if (BLOCKED_CHANNELS.length > 0) {
            const blockedSet = new Set(BLOCKED_CHANNELS.map(n => normalizeChannelName(n)));
            const nomiInLista = (finalContent.match(/^#EXTINF:.*,(.*)$/gm) || []).map(l => { const m = l.match(/,(.*)/); return m ? m[1].trim() : ''; });
            bloccatiRimossi = nomiInLista.filter(n => blockedSet.has(normalizeChannelName(n)));
            const before = (finalContent.match(/#EXTINF/g) || []).length;
            finalContent = removeChannelsByNormalized(finalContent, blockedSet);
            const after = (finalContent.match(/#EXTINF/g) || []).length;
            if (before !== after) console.log('[blocked] rimossi', before - after, 'canali:', bloccatiRimossi.join(', '));
        }

        // ============================================================
        // DIAGNOSTICA: campo "diag" allegato a OGNI risposta, visibile
        // da DevTools (Ispeziona -> Rete -> get-list -> Risposta).
        // Restituito anche da solo con body.debug === true.
        // Contiene solo conteggi/nomi: nessun dato sensibile.
        // ============================================================
        const cnt = s => (String(s || '').match(/#EXTINF/g) || []).length;
        const daznSTNomi = (String(F.d1ST || '').split('\n'))
            .filter(l => l.trim().startsWith('#EXTINF:'))
            .map(l => { const m = l.match(/,(.*)/); return m ? m[1].trim() : ''; })
            .filter(Boolean);
        const diag = {
            timestamp: new Date().toISOString(),
            envPresenti: {
                GISTSTEF_ID: !!(process.env.GISTSTEF_ID || '').trim(),
                DAZN_GIST_ID: !!(process.env.DAZN_GIST_ID || '').trim(),
                GIST_RAW_URL: !!process.env.GIST_RAW_URL
            },
            proxy: safePasswordCheck(psw, listaPassSte) ? 'ste' : (safePasswordCheck(psw, listaPassTerzo) ? 'terzo' : 'mio'),
            blocchi: {
                sky: finalSkyChannels.length,
                base: cnt(baseContentFiltered),
                dazn: cnt(F.dazn),
                daznEvents: cnt(F.daznEvents),
                daznST_stef: cnt(F.d1ST),
                daznST_nomi: daznSTNomi,
                primevideoDE: cnt(F.pvDE),
                nerozone: cnt(nerozoneContent),
                daznSwiss: cnt(F.swiss),
                bluesport: cnt(bluesportContent),
                eurosportRsi: cnt(eurosportRsiContent),
                comoTV: cnt(F.como),
                TOTALE: cnt(finalContent)
            },
            bloccatiRimossi
        };
        if (body.debug === true) {
            return res.status(200).json({ debug: true, ...diag });
        }

        const f1OnlyPasswords = (process.env.F1_ONLY_PASSWORD || "").split(',').map(p => p.trim().toLowerCase());
        if (f1OnlyPasswords.includes(psw.toLowerCase())) {
            const f1FromSky = finalSkyChannels.find(c => normalizeChannelName(c.name).includes("SPORTF1") || c.name.toUpperCase().includes("SKY SPORT F1"));
            if (f1FromSky) {
                let filtered = "#EXTM3U\n" + buildM3U(f1FromSky);
                const proxied = applyProxy(filtered, proxyDaUsare);
                const encoded = Buffer.from(proxied, 'utf-8').toString('base64');
                return res.status(200).json({ m3u: encoded, diag });
            }
        }

        const proxied = applyProxy(finalContent, proxyDaUsare);
        const encoded = Buffer.from(proxied, 'utf-8').toString('base64');
        return res.status(200).json({ m3u: encoded, diag });

    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "Errore caricamento liste" });
    }
}
