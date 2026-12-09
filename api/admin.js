import { createClient } from '@vercel/kv';
import crypto from 'crypto';

const MAX_FAILED = 10;
const RATE_WINDOW = 300;
const BLOCKED_SENTINEL = '__BLOCKED__';

function sha256hex(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }

function getClientIp(req) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string') return xff.split(',')[0].trim();
    return req.socket?.remoteAddress || 'unknown';
}

function maskPassword(p) {
    if (!p) return '****';
    if (p.length <= 4) return '*'.repeat(p.length);
    return p.slice(0, 2) + '•'.repeat(Math.min(8, p.length - 4)) + p.slice(-2);
}

async function listSessionKeys(kv) {
    let allKeys = [];
    let cursor = 0;
    try {
        do {
            const reply = await kv.scan(cursor, { match: 'sess:*', count: 100 });
            cursor = Number(reply[0]);
            if (reply[1] && reply[1].length > 0) {
                allKeys.push(...reply[1]);
            }
        } while (cursor !== 0);
    } catch (e) {
        console.error("Errore scan KV:", e);
        throw new Error("Errore connessione al database KV");
    }
    return allKeys;
}

export default async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') return res.status(200).end();
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    let body = {};
    try {
        const buffers = [];
        for await (const chunk of req) buffers.push(chunk);
        body = JSON.parse(Buffer.concat(buffers).toString() || '{}');
    } catch { body = {}; }

    const password = String(body.password || '').trim();
    const action = String(body.action || 'list').toLowerCase();
    if (!password) return res.status(400).json({ error: 'Password mancante' });

    if (!process.env.KV_REST_API_URL || !process.env.KV_REST_API_TOKEN) {
         return res.status(500).json({ error: 'Mancano le variabili KV_REST_API_URL o KV_REST_API_TOKEN su Vercel' });
    }

    const kv = createClient({ url: process.env.KV_REST_API_URL, token: process.env.KV_REST_API_TOKEN });

    const ip = getClientIp(req);
    const rlKey = `rl:admin:${ip}`;
    const attempts = parseInt(await kv.get(rlKey) || '0', 10);
    if (attempts >= MAX_FAILED) return res.status(429).json({ error: 'Troppi tentativi falliti. Riprova tra 5 minuti.' });

    const adminPasswords = (process.env.PASS_PROXY_MIO || '')
        .split(',').map(p => p.trim()).filter(p => p !== '');
    if (adminPasswords.length === 0) return res.status(500).json({ error: 'Admin non configurato (PASS_PROXY_MIO vuoto)' });

    let ok = false;
    const h = crypto.createHmac('sha256', 'admin').update(password).digest();
    for (const p of adminPasswords) {
        const hh = crypto.createHmac('sha256', 'admin').update(p).digest();
        try { if (crypto.timingSafeEqual(h, hh)) ok = true; } catch {}
    }
    if (!ok) {
        await kv.set(rlKey, String(attempts + 1), { ex: RATE_WINDOW });
        return res.status(401).json({ error: 'Password admin errata' });
    }
    if (attempts > 0) await kv.del(rlKey);

    const pwdToInfo = new Map();
    const addList = (list, label) => {
        (list || '').split(',').map(p => p.trim()).filter(Boolean).forEach(p => {
            pwdToInfo.set(sha256hex(p), { label, preview: maskPassword(p) });
        });
    };
    addList(process.env.MASTER_PASSWORD, 'master');
    addList(process.env.PASS_PROXY_MIO, 'proxy_mio');
    addList(process.env.PASS_PROXY_STE, 'proxy_ste');
    addList(process.env.PASS_PROXY_TERZO, 'proxy_terzo');
    addList(process.env.F1_ONLY_PASSWORD, 'f1_only');

    try {
        if (action === 'list') {
            const keys = await listSessionKeys(kv);
            const sessions = [];
            
            for (const key of keys) {
                const phash = String(key).replace(/^sess:/, '');
                try {
                    const [ttl, rawVal] = await Promise.all([
                        kv.ttl(key),
                        kv.get(key)
                    ]);
                    
                    if (rawVal === null) continue; 

                    const blocked = rawVal === BLOCKED_SENTINEL;
                    const info = pwdToInfo.get(phash);
                    
                    let realSessionId = rawVal;
                    let channel = null;
                    let startedAt = null;

                    // Prova a estrarre canale e data se il valore è un JSON (o un oggetto)
                    if (!blocked && rawVal) {
                        let parsed = rawVal;
                        if (typeof rawVal === 'string' && rawVal.trim().startsWith('{')) {
                            try { parsed = JSON.parse(rawVal); } catch (e) {}
                        }
                        
                        if (typeof parsed === 'object' && parsed !== null) {
                            realSessionId = parsed.sessionId || parsed.id || rawVal;
                            channel = parsed.channel || parsed.canale || parsed.channelName || parsed.ch || null;
                            startedAt = parsed.startedAt || parsed.openedAt || parsed.createdAt || parsed.startTime || parsed.opened_at || parsed.started_at || null;
                        }
                    }

                    sessions.push({
                        phash,
                        phashShort: phash.slice(0, 12) + '…',
                        sessionId: blocked ? null : realSessionId,
                        blocked,
                        ttl: Number(ttl) || 0,
                        label: info?.label || 'unknown',
                        passwordPreview: info?.preview || '(sconosciuta)',
                        channel: channel,      // <-- Aggiunto
                        startedAt: startedAt   // <-- Aggiunto
                    });
                } catch (e) {
                    console.error("Errore lettura chiave", key, e);
                }
            }
            
            sessions.sort((a, b) => (b.blocked - a.blocked) || (b.ttl - a.ttl));
            return res.status(200).json({ sessions, count: sessions.length });
        }

        if (action === 'revoke') {
            const phash = String(body.phash || '').trim();
            if (!/^[a-f0-9]{64}$/i.test(phash)) return res.status(400).json({ error: 'phash non valido' });
            
            await kv.set(`sess:${phash}`, 'KICKED_' + Date.now(), { ex: 15 });
            
            return res.status(200).json({ status: 'kicked', phash });
        }

        if (action === 'unblock') {
            const phash = String(body.phash || '').trim();
            if (!/^[a-f0-9]{64}$/i.test(phash)) return res.status(400).json({ error: 'phash non valido' });
            await kv.del(`sess:${phash}`);
            return res.status(200).json({ status: 'unblocked', phash });
        }

        if (action === 'revoke_all') {
            const keys = await listSessionKeys(kv);
            let removed = 0;
            for (const key of keys) { await kv.del(key); removed++; }
            return res.status(200).json({ status: 'revoked_all', removed });
        }

        return res.status(400).json({ error: 'Azione non valida' });
    } catch (err) {
        console.error('admin error:', err);
        return res.status(500).json({ error: 'Errore API: ' + err.message });
    }
}
