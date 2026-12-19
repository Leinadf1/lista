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
    // >>> SKY PROXY: riemette stream_headers se presenti (prima venivano persi)
    if (channel.stream_headers && Object.keys(channel.stream_headers).length > 0) {
        const hs = Object.entries(channel.stream_headers).map(([k, v]) => `${k}=${v}`).join('&');
        out += `#KODIPROP:inputstream.adaptive.stream_headers=${hs}\n`;
    }
    out += `#KODIPROP:inputstream.adaptive.license_key=${channel.drm}\n`;
    out += channel.url + '\n';
    return out;
}

function parseM3U(content) {
    const lines = content.split('\n').map(l => l.trim());
    const channels = [];
    // >>> SKY PROXY: aggiunto stream_headers al default
    let current = { name: "", logo: "", group_title: "SKY", drm: "{}", url: "", stream_headers: {} };
    for (let line of lines) {
        if (line.startsWith('#KODIPROP:inputstream.adaptive.license_key=')) {
            const val = line.split('=')[1];
            if (val) {
                try { current.drm = JSON.stringify(JSON.parse(val)); }
                catch { const parts = val.split(':'); current.drm = parts.length === 2 ? JSON.stringify({ [parts[0].trim()]: parts[1].trim() }) : val; }
            }
        }
        // >>> SKY PROXY: nuovo branch per stream_headers
        else if (line.startsWith('#KODIPROP:inputstream.adaptive.stream_headers=')) {
            const val = line.substring(line.indexOf('=') + 1).trim();
            if (val) {
                val.split('&').forEach(pair => {
                    const eq = pair.indexOf('=');
                    if (eq > 0) {
                        const k = pair.substring(0, eq).trim();
                        const v = pair.substring(eq + 1).trim();
                        if (k && v) current.stream_headers[k] = v;
                    }
                });
            }
        }
        else if (line.startsWith('#EXTINF:')) {
            const logo = line.match(/tvg-logo="([^"]+)"/i); const group = line.match(/group-title="([^"]+)"/i); const name = line.match(/,(.*)/);
            if (logo) current.logo = logo[1]; if (group) current.group_title = group[1]; if (name) current.name = name[1].trim();
        } else if (line.startsWith('http')) {
            current.url = line;
            if (current.name && current.url) channels.push({ ...current });
            // >>> SKY PROXY: reset stream_headers
            current = { name: "", logo: "", group_title: "SKY", drm: "{}", url: "", stream_headers: {} };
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
function pickFreshChannel(name, candidates) {
    for (const list of candidates) {
        const match = findBackupChannel(name, list);
        if (match && !isChannelExpired(match)) {
            return match;
        }
    }
    return null;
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
function forceGroupTitle(content, targetGroup) {
    if (!content || !targetGroup) return content;
    return content.split('\n').map(line => {
        if (!line.trim().startsWith('#EXTINF:')) return line;
        if (/group-title="[^"]*"/i.test(line)) {
            return line.replace(/group-title="[^"]*"/i, `group-title="${targetGroup}"`);
        }
        const commaIdx = line.indexOf(',');
        if (commaIdx !== -1) {
            return `${line.slice(0, commaIdx)} group-title="${targetGroup}"${line.slice(commaIdx)}`;
        }
        return `${line} group-title="${targetGroup}"`;
    }).join('\n');
}
function withCacheBust(url) { const sep = url.includes('?') ? '&' : '?'; return `${url}${sep}t=${Date.now()}&r=${Math.random().toString(36).slice(2)}`; }
const DAZN1_LOGO_FIXED = "https://nowtv-live.pages.dev/logos/dazn1.svg";
function applyDazn1LogoOverride(content) { return !content ? content : content.replace(/(#EXTINF:[^\n]*?tvg-name="DAZN\s+1(?:\s[^"]*)?"[^\n]*?)tvg-logo="[^"]*"/gim, `$1tvg-logo="${DAZN1_LOGO_FIXED}"`); }

// ============================================================
// CLASSIFICAZIONE / SPLIT DEI GRUPPI PRIME VIDEO
// ============================================================
function classifyPrimeVideoBlock(block) {
    const g = getBlockGroup(block).trim().toLowerCase().replace(/\s+/g, ' ');
    if (g.includes('prime') && g.includes('ucl')) return 'ucl';
    if (g.includes('paramount')) return 'paramount';
    if (g === 'prime video' || g === 'primevideo') return 'primevideo';
    return null;
}

function splitPrimeVideoGroups(content) {
    if (!content) return { ucl: '', paramount: '', primevideo: '', others: '' };
    const blocks = splitM3UBlocks(content);
    const buckets = { ucl: [], paramount: [], primevideo: [], others: [] };
    for (const block of blocks) {
        const kind = classifyPrimeVideoBlock(block);
        if (kind === 'ucl') buckets.ucl.push(block);
        else if (kind === 'paramount') buckets.paramount.push(block);
        else if (kind === 'primevideo') buckets.primevideo.push(block);
        else buckets.others.push(block);
    }
    return {
        ucl: blocksToContent(buckets.ucl),
        paramount: blocksToContent(buckets.paramount),
        primevideo: blocksToContent(buckets.primevideo),
        others: blocksToContent(buckets.others)
    };
}

// ============================================================
// SOLO DAZN ST: inserisce il dazn-token nell'URL .mpd
// ============================================================
function injectTokenInDaznStMpd(content) {
    if (!content) return content;
    const blocks = splitM3UBlocks(content);
    if (blocks.length === 0) return content;

    const updatedBlocks = blocks.map(block => {
        const group = getBlockGroup(block).toLowerCase().trim();
        if (group !== 'dazn st') return block;

        let token = null;
        for (const rawLine of block) {
            const match = rawLine.trim().match(/^#KODIPROP:inputstream\.adaptive\.stream_headers=.*?\bdazn-token=([^\s&;]+)/i);
            if (match && match[1]) {
                token = match[1].trim();
                break;
            }
        }
        if (!token) return block;

        return block.map(rawLine => {
            const trimmed = rawLine.trim();
            if (!/^https?:\/\//i.test(trimmed)) return rawLine;

            try {
                const parsed = new URL(trimmed);
                if (!parsed.pathname.toLowerCase().endsWith('.mpd')) return rawLine;
                if (parsed.pathname.startsWith('/@')) return rawLine;

                const newUrl = `${parsed.origin}/@${token}${parsed.pathname}${parsed.search}${parsed.hash}`;
                return rawLine.replace(trimmed, newUrl);
            } catch {
                return rawLine;
            }
        });
    });

    return blocksToContent(updatedBlocks);
}

// ============================================================
// LEAK DETECTION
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
// PROXY LOGIC (DAZN / NEROZONE) — invariato
// ============================================================
const NEROZONE_RELAY_URL = 'https://mandra-ua-relay.nowtvpages.workers.dev/';

function getChannelMeta(extinf) {
    const gm = extinf.match(/group-title="([^"]+)"/i);
    const nm = extinf.match(/,(.*)/);
    const group = gm ? gm[1].trim() : '';
    const name = nm ? nm[1].trim() : '';
    const groupLower = group.toLowerCase();
    const gN = groupLower.replace(/[\s\-_]/g, '');
    const nN = name.toLowerCase().replace(/[\s\-_]/g, '');
    const isDaznNeroZoneCategory = groupLower === 'dazn nerozone';
    const isDaznSTCategory = groupLower === 'dazn st' || gN === 'daznst';
    const isDaznLineariCategory = groupLower === 'dazn lineari' || gN === 'daznlineari';
    return { group, name, gN, nN, isDaznNeroZoneCategory, isDaznSTCategory, isDaznLineariCategory };
}

function shouldUseMainProxy(extinf, url) {
    if (!url || url.includes('.workers.dev/')) return false;

    const { nN, isDaznSTCategory, isDaznLineariCategory } = getChannelMeta(extinf);

    if (isDaznSTCategory) return false;

    if (isDaznLineariCategory) {
        if (nN === 'dazn1warp') return true;
        if (nN === 'dazn1') return false;
        return true;
    }

    try {
        const host = new URL(url).hostname.toLowerCase();
        if (host.includes('dazn') && !host.includes('-tm-')) {
            return true;
        }
    } catch {}

    return false;
}

function buildProxiedUrl(extinf, url, proxyUrl) {
    const { isDaznNeroZoneCategory } = getChannelMeta(extinf);

    if (isDaznNeroZoneCategory) {
        const hasRelay = url.includes('mandra-ua-relay.nowtvpages.workers.dev/');
        return hasRelay ? url : `${NEROZONE_RELAY_URL}${url}`;
    }

    if (shouldUseMainProxy(extinf, url)) {
        return `${proxyUrl}${url}`;
    }

    return url;
}

function applyProxy(content, proxyUrl) {
    if (!content) return content;
    const lines = content.split('\n');
    const out = [];
    let currentExtinf = null;

    for (const raw of lines) {
        const line = raw.trim();
        if (line.startsWith('#EXTINF:')) {
            currentExtinf = line;
            out.push(raw);
            continue;
        }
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
// >>> SKY PROXY — SOLO canali Sky/nowita passano dal Worker
// ============================================================
const SKY_PROXY_BASE = process.env.SKY_PROXY_URL || 'https://skm3u8.miniclashroyale3636-cdc.workers.dev';
const SKY_DEFAULT_HEADERS = {
    'Referer': 'https://www.nowtv.it/',
    'Origin': 'https://www.nowtv.it',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
};

function isNowItaBlock(groupLower, blockHeaders) {
    if (groupLower === 'nowita') return true;
    for (const [k, v] of Object.entries(blockHeaders)) {
        const kl = k.toLowerCase();
        const vl = String(v).toLowerCase();
        if ((kl === 'referer' || kl === 'origin') && vl.includes('nowtv.it')) return true;
    }
    return false;
}

function applySkyProxy(content) {
    if (!content || !SKY_PROXY_BASE) return content;
    const lines = content.split('\n');
    const out = [];
    let blockLines = [];
    let blockGroup = '';
    let blockHeaders = {};
    let hasExtinf = false;

    const flushBlock = () => {
        if (blockLines.length === 0) return;
        const groupLower = blockGroup.toLowerCase().trim();
        const isDaznGroup = groupLower.includes('dazn');
        const useProxy = !isDaznGroup && isNowItaBlock(groupLower, blockHeaders);

        if (useProxy) {
            const finalHeaders = Object.keys(blockHeaders).length > 0
                ? blockHeaders
                : { ...SKY_DEFAULT_HEADERS };
            const hb64 = Buffer.from(JSON.stringify(finalHeaders), 'utf-8').toString('base64');

            for (const l of blockLines) {
                const t = l.trim();
                // Rimuove la riga stream_headers: gli header sono passati via query param
                if (t.startsWith('#KODIPROP:inputstream.adaptive.stream_headers=')) continue;
                if (/^https?:\/\//i.test(t) && !t.includes('.workers.dev/')) {
                    out.push(`${SKY_PROXY_BASE}/?url=${encodeURIComponent(t)}&h=${encodeURIComponent(hb64)}`);
                } else {
                    out.push(l);
                }
            }
        } else {
            out.push(...blockLines);
        }

        blockLines = [];
        blockGroup = '';
        blockHeaders = {};
        hasExtinf = false;
    };

    for (const raw of lines) {
        const line = raw.trim();

        if (line.startsWith('#EXTINF:')) {
            flushBlock();
            const gm = line.match(/group-title="([^"]+)"/i);
            blockGroup = gm ? gm[1] : '';
            blockHeaders = {};
            hasExtinf = true;
            blockLines.push(raw);
            continue;
        }

        if (hasExtinf) {
            if (line.startsWith('#KODIPROP:inputstream.adaptive.stream_headers=')) {
                const val = line.substring(line.indexOf('=') + 1).trim();
                if (val) {
                    val.split('&').forEach(pair => {
                        const eq = pair.indexOf('=');
                        if (eq > 0) {
                            const k = pair.substring(0, eq).trim();
                            const v = pair.substring(eq + 1).trim();
                            if (k && v) blockHeaders[k] = v;
                        }
                    });
                }
            }
            blockLines.push(raw);
            if (/^https?:\/\//i.test(line)) flushBlock();
            continue;
        }

        out.push(raw);
    }

    flushBlock();
    return out.join('\n');
}
// ============================================================
// FINE SKY PROXY
// ============================================================

// ============================================================
// BLOCCO DISCRETO SOLO GROUP-TITLE ESATTO (BLKSP_PSW)
// ============================================================
async function keepExactGroupSnapshot(content, kv) {
    if (!content || !kv) return content;

    const exactTargetGroup = Buffer.from('c3BvcnQ=', 'base64').toString('utf8').toLowerCase();
    const storeKey = `cfg_grp_exact_${Buffer.from(exactTargetGroup).toString('hex')}`;

    const blocks = splitM3UBlocks(content);
    if (blocks.length === 0) return content;

    const currentExactBlocks = [];
    for (const block of blocks) {
        if (getBlockGroup(block).trim().toLowerCase() === exactTargetGroup) {
            currentExactBlocks.push(block.join('\n'));
        }
    }

    const currentSlice = currentExactBlocks.join('\n\n');
    let frozenSlice = await kv.get(storeKey);

    if (!frozenSlice && currentSlice) {
        frozenSlice = currentSlice;
        await kv.set(storeKey, frozenSlice);
        return content;
    }

    if (!frozenSlice) return content;

    const frozenBlocks = splitM3UBlocks(frozenSlice);
    if (frozenBlocks.length === 0) return content;

    const outputBlocks = [];
    let insertedFrozen = false;

    for (const block of blocks) {
        const isExactMatch = getBlockGroup(block).trim().toLowerCase() === exactTargetGroup;
        if (!isExactMatch) {
            outputBlocks.push(block.join('\n'));
            continue;
        }
        if (!insertedFrozen) {
            for (const fBlock of frozenBlocks) {
                outputBlocks.push(fBlock.join('\n'));
            }
            insertedFrozen = true;
        }
    }

    return '#EXTM3U\n\n' + outputBlocks.join('\n\n') + '\n';
}

// ============================================================
// HANDLER PRINCIPALE
// ============================================================
export default async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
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
    const blkSpPasswords  = (process.env.BLKSP_PSW || '').split(',').map(p => p.trim()).filter(p => p !== '');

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

        let dazn1Content = "";
        try {
            let stefId = process.env.GISTSTEF_ID;
            if (stefId) {
                if (stefId.includes('gist.github.com')) {
                    const parts = stefId.split('/');
                    stefId = parts[parts.length - 1];
                }
                const r = await fetch(withCacheBust(`https://gist.githubusercontent.com/gistsecurity/${stefId}/raw/dazn.m3u`));
                if (r.ok) {
                    dazn1Content = (await r.text()).replace(/^#EXTM3U\s*\n?/i, '').trim();
                    dazn1Content = forceGroupTitle(dazn1Content, "DAZN ST");
                    dazn1Content = injectTokenInDaznStMpd(dazn1Content);
                }
            }
        } catch (e) {}

        const primevideoSplit = splitByGroup(primevideoContent, "DAZN PRIMEVIDEO DE");
        const pvGroups = splitPrimeVideoGroups(primevideoSplit.others);

        const F = {
            dazn: applyDazn1LogoOverride(daznContent),
            daznEvents: applyDazn1LogoOverride(daznEventsContent),
            d1Rest: applyDazn1LogoOverride(dazn1Content),
            pvDE: applyDazn1LogoOverride(primevideoSplit.matching),
            pvParamount: applyDazn1LogoOverride(pvGroups.paramount),
            pvUcl: applyDazn1LogoOverride(pvGroups.ucl),
            pvPrimeVideo: applyDazn1LogoOverride(pvGroups.primevideo),
            pvOther: applyDazn1LogoOverride(pvGroups.others),
            swiss: applyDazn1LogoOverride(daznSwissContent),
            como: applyDazn1LogoOverride(comotvContent)
        };

        const sky3NamesNorm = new Set(sky3Channels.map(ch => normalizeChannelName(ch.name)));
        const extraFromSky1 = skyChannels.filter(ch => !sky3NamesNorm.has(normalizeChannelName(ch.name)));
        const allSky3Norm = new Set([
            ...sky3NamesNorm,
            ...extraFromSky1.map(ch => normalizeChannelName(ch.name))
        ]);
        const extraFromSky2 = backupChannels.filter(ch => !allSky3Norm.has(normalizeChannelName(ch.name)));

        const primarySkyList = [...sky3Channels, ...extraFromSky1, ...extraFromSky2];

        let finalSkyChannels = primarySkyList.map(ch => {
            if (!isChannelExpired(ch)) return ch;

            const fresh = pickFreshChannel(ch.name, [
                skyChannels,
                backupChannels,
                baseChannels
            ]);

            if (!fresh) return ch;

            // >>> SKY PROXY: preserva stream_headers anche quando si fa il refresh
            const hasFreshHeaders = fresh.stream_headers && Object.keys(fresh.stream_headers).length > 0;
            return {
                ...ch,
                url: fresh.url,
                drm: fresh.drm,
                stream_headers: hasFreshHeaders ? fresh.stream_headers : (ch.stream_headers || {})
            };
        });

        const skyNamesSet = new Set(finalSkyChannels.map(ch => ch.name.toUpperCase()));
        const baseContentFiltered = removeChannelsByName(fileContent, skyNamesSet);

        let finalContent = "#EXTM3U\n";
        if (finalSkyChannels.length > 0) finalContent += finalSkyChannels.map(buildM3U).join('\n') + "\n";
        if (baseContentFiltered.trim().length > 0) finalContent += baseContentFiltered + "\n";

        const appendedBlocks = [
            F.dazn,
            F.daznEvents,
            F.d1Rest,
            nerozoneContent,
            F.pvDE,
            F.swiss,
            F.pvParamount,
            F.pvUcl,
            bluesportContent,
            F.pvPrimeVideo,
            F.como,
            F.pvOther,
            eurosportRsiContent
        ];

        for (const blocco of appendedBlocks) {
            if (blocco) finalContent = finalContent.trimEnd() + "\n" + blocco;
        }

        if (safePasswordCheck(psw, blkSpPasswords)) {
            finalContent = await keepExactGroupSnapshot(finalContent, kv);
        }

        // >>> SKY PROXY: prima il proxy "generico" (DAZN/Nerozone), poi quello Sky/nowita
        let proxied = applyProxy(finalContent, proxyDaUsare);
        proxied = applySkyProxy(proxied);
        const encoded = Buffer.from(proxied, 'utf-8').toString('base64');
        return res.status(200).json({ m3u: encoded });

    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "Errore caricamento liste" });
    }
}
