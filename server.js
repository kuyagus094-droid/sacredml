const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const app = express();

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const RAW_MAIN_PANEL_URL = (process.env.MAIN_PANEL_URL || "").trim().replace(/\/+$/, '');
const ADMIN_PASS = process.env.ADMIN_PASS || "sacred";
const DATA_FILE = path.join(__dirname, 'keys.json');

// Local persistent store used in standalone mode (when MAIN_PANEL_URL is unset or points to self)
let localKeys = {};
try {
    if (fs.existsSync(DATA_FILE)) {
        const raw = fs.readFileSync(DATA_FILE, 'utf8');
        if (raw.trim()) {
            localKeys = JSON.parse(raw);
        }
    }
} catch (err) {
    console.warn("Could not load keys.json, starting with empty in-memory store:", err.message);
    localKeys = {};
}

function saveLocalKeys() {
    try {
        fs.writeFileSync(DATA_FILE, JSON.stringify(localKeys, null, 2), 'utf8');
    } catch (err) {
        console.warn("Could not write keys.json:", err.message);
    }
}

function calculateDurationMs(duration, unit) {
    const val = Math.max(1, Number(duration) || 1);
    switch (String(unit || 'minutes').toLowerCase()) {
        case 'seconds': return val * 1000;
        case 'minutes': return val * 60 * 1000;
        case 'hours': return val * 60 * 60 * 1000;
        case 'days': return val * 24 * 60 * 60 * 1000;
        case 'months': return val * 30 * 24 * 60 * 60 * 1000;
        case 'years': return val * 365 * 24 * 60 * 60 * 1000;
        default: return val * 60 * 1000;
    }
}

function refreshKeyStatuses() {
    let changed = false;
    const now = Date.now();
    for (const k of Object.keys(localKeys)) {
        const item = localKeys[k];
        if (item.status === "ACTIVE" && item.expires && now > new Date(item.expires).getTime()) {
            item.status = "EXPIRED";
            item.remainingMs = 0;
            changed = true;
        }
    }
    if (changed) saveLocalKeys();
}

function isExternalPanelConfigured(req) {
    if (!RAW_MAIN_PANEL_URL) return false;
    try {
        const targetHost = new URL(RAW_MAIN_PANEL_URL).host.toLowerCase();
        const currentHost = (req.get('host') || '').toLowerCase();
        if (!targetHost || targetHost === currentHost || targetHost === 'sacredml.onrender.com' && currentHost.includes('sacredml.onrender.com')) {
            return false;
        }
        return true;
    } catch {
        return false;
    }
}

async function fetchWithRetry(url, options, retries = 3, delay = 3000) {
    for (let i = 0; i < retries; i++) {
        try {
            const response = await fetch(url, options);
            if ([502, 503, 504].includes(response.status) && i < retries - 1) {
                await new Promise(r => setTimeout(r, delay));
                continue;
            }
            return response;
        } catch (err) {
            if (i < retries - 1) {
                await new Promise(r => setTimeout(r, delay));
                continue;
            }
            throw err;
        }
    }
}

async function safeParseJson(response) {
    const text = await response.text();
    try {
        return JSON.parse(text);
    } catch {
        throw new Error(`Upstream returned non-JSON (HTTP ${response.status})`);
    }
}

function verifyLocalKey(key, hwid) {
    refreshKeyStatuses();
    const keyData = localKeys[key];
    if (!keyData) {
        return { ok: false, status: 403, body: { status: "error", message: "Invalid Key" } };
    }
    if (keyData.status === "PAUSED") {
        return { ok: false, status: 403, body: { status: "error", message: "Key is Paused" } };
    }
    if (keyData.status === "EXPIRED") {
        return { ok: false, status: 403, body: { status: "error", message: "Key Expired" } };
    }
    if (keyData.status === "UNUSED") {
        const ms = keyData.remainingMs || calculateDurationMs(keyData.duration, keyData.unit);
        keyData.status = "ACTIVE";
        keyData.hwid = hwid;
        keyData.expires = new Date(Date.now() + ms).toISOString();
        keyData.remainingMs = ms;
        saveLocalKeys();
        return { ok: true, status: 200, body: { status: "success", expires: keyData.expires } };
    }
    if (keyData.hwid && keyData.hwid !== hwid) {
        return { ok: false, status: 403, body: { status: "error", message: "HWID Mismatch" } };
    }
    if (!keyData.hwid) {
        keyData.hwid = hwid;
        saveLocalKeys();
    }
    return { ok: true, status: 200, body: { status: "success", expires: keyData.expires } };
}

app.post('/verify', async (req, res) => {
    const { key, hwid } = req.body || {};
    if (!key || !hwid) return res.status(400).json({ status: "error", message: "Missing Data" });

    if (!isExternalPanelConfigured(req)) {
        const result = verifyLocalKey(key, hwid);
        return res.status(result.status).json(result.body);
    }

    try {
        const response = await fetchWithRetry(`${RAW_MAIN_PANEL_URL}/verify`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ key, hwid })
        });
        const data = await safeParseJson(response);
        return res.status(response.status).json(data);
    } catch (err) {
        console.error("Verify Error:", err.message);
        res.status(500).json({ status: "error", message: "Main Panel is waking up. Please try again." });
    }
});

app.get('/list', async (req, res) => {
    const resellerKey = req.query.password;
    let deviceHwid = req.query.hwid;

    if (!deviceHwid || deviceHwid === "undefined" || deviceHwid === "null" || deviceHwid.trim() === "") {
        deviceHwid = "WEB-FALLBACK-" + Math.random().toString(36).substring(2, 10);
    }
    if (!resellerKey) return res.status(401).json({ status: "error", message: "Missing Key" });

    if (!isExternalPanelConfigured(req)) {
        if (resellerKey !== ADMIN_PASS) {
            return res.status(403).json({ status: "error", message: "Invalid Key Found!" });
        }
        refreshKeyStatuses();
        return res.json(localKeys);
    }

    try {
        const verifyRes = await fetchWithRetry(`${RAW_MAIN_PANEL_URL}/verify-reseller`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ key: resellerKey, hwid: deviceHwid })
        });
        const verifyData = await safeParseJson(verifyRes);

        if (verifyData.status !== "success") {
            return res.status(403).json({ status: "error", message: verifyData.message || "Access Denied" });
        }

        const response = await fetchWithRetry(`${RAW_MAIN_PANEL_URL}/list-reseller?resellerKey=${encodeURIComponent(resellerKey)}`);
        const myKeys = await safeParseJson(response);
        res.json(myKeys);
    } catch (err) {
        console.error("List Error:", err.message);
        res.status(500).json({ status: "error", message: "Could not reach Main Panel. Check MAIN_PANEL_URL." });
    }
});

app.get('/generate', async (req, res) => {
    const { password, duration, unit, hwid } = req.query;

    if (!isExternalPanelConfigured(req)) {
        if (password !== ADMIN_PASS) {
            return res.status(403).json({ status: "error", message: "Invalid Key" });
        }
        const dur = Math.max(1, parseInt(duration, 10) || 1);
        const validUnits = ['seconds', 'minutes', 'hours', 'days', 'months', 'years'];
        const chosenUnit = validUnits.includes(String(unit).toLowerCase()) ? String(unit).toLowerCase() : 'minutes';
        const part = () => crypto.randomBytes(2).toString('hex').toUpperCase();
        const newKey = `CODEX-${part()}-${part()}-${part()}`;

        localKeys[newKey] = {
            status: "UNUSED",
            duration: dur,
            unit: chosenUnit,
            createdAt: Date.now(),
            expires: null,
            hwid: null,
            remainingMs: calculateDurationMs(dur, chosenUnit)
        };
        saveLocalKeys();
        return res.json({ status: "success", key: newKey });
    }

    try {
        const verifyRes = await fetchWithRetry(`${RAW_MAIN_PANEL_URL}/verify-reseller`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ key: password, hwid })
        });
        const verifyData = await safeParseJson(verifyRes);
        if (verifyData.status !== "success") return res.status(403).json({ status: "error", message: verifyData.message || "Invalid Key" });

        const response = await fetchWithRetry(`${RAW_MAIN_PANEL_URL}/api/reseller-generate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ resellerKey: password, duration, unit })
        });
        const data = await safeParseJson(response);
        res.json(data);
    } catch (err) {
        console.error("Generate Error:", err.message);
        res.status(500).json({ status: "error", message: "Server Error" });
    }
});

app.get('/toggle-pause', async (req, res) => {
    const { password, key, hwid } = req.query;

    if (!isExternalPanelConfigured(req)) {
        if (password !== ADMIN_PASS) {
            return res.status(403).json({ status: "error", message: "Invalid Key" });
        }
        const keyData = localKeys[key];
        if (!keyData) {
            return res.status(404).json({ status: "error", message: "Key not found" });
        }
        refreshKeyStatuses();
        if (keyData.status === "ACTIVE") {
            const left = keyData.expires ? Math.max(0, new Date(keyData.expires).getTime() - Date.now()) : 0;
            keyData.remainingMs = left;
            keyData.expires = null;
            keyData.status = "PAUSED";
        } else if (keyData.status === "PAUSED" || keyData.status === "UNUSED") {
            const ms = keyData.remainingMs || calculateDurationMs(keyData.duration, keyData.unit);
            keyData.status = "ACTIVE";
            keyData.expires = new Date(Date.now() + ms).toISOString();
            keyData.remainingMs = ms;
        }
        saveLocalKeys();
        return res.json({ status: "success", keyStatus: keyData.status });
    }

    try {
        const verifyRes = await fetchWithRetry(`${RAW_MAIN_PANEL_URL}/verify-reseller`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ key: password, hwid })
        });
        const verifyData = await safeParseJson(verifyRes);
        if (verifyData.status !== "success") return res.status(403).json({ status: "error", message: verifyData.message || "Invalid Key" });

        const response = await fetchWithRetry(`${RAW_MAIN_PANEL_URL}/toggle-pause?password=${encodeURIComponent(ADMIN_PASS)}&key=${encodeURIComponent(key)}`);
        const data = await safeParseJson(response);
        res.json(data);
    } catch (err) {
        console.error("Toggle Pause Error:", err.message);
        res.status(500).json({ status: "error", message: "Server Error" });
    }
});

app.get('/delete', async (req, res) => {
    const { password, key, hwid } = req.query;

    if (!isExternalPanelConfigured(req)) {
        if (password !== ADMIN_PASS) {
            return res.status(403).json({ status: "error", message: "Invalid Key" });
        }
        if (localKeys[key]) {
            delete localKeys[key];
            saveLocalKeys();
        }
        return res.json({ status: "success" });
    }

    try {
        const verifyRes = await fetchWithRetry(`${RAW_MAIN_PANEL_URL}/verify-reseller`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ key: password, hwid })
        });
        const verifyData = await safeParseJson(verifyRes);
        if (verifyData.status !== "success") return res.status(403).json({ status: "error", message: verifyData.message || "Invalid Key" });

        const response = await fetchWithRetry(`${RAW_MAIN_PANEL_URL}/delete?password=${encodeURIComponent(ADMIN_PASS)}&key=${encodeURIComponent(key)}`);
        const data = await safeParseJson(response);
        res.json(data);
    } catch (err) {
        console.error("Delete Error:", err.message);
        res.status(500).json({ status: "error", message: "Server Error" });
    }
});

app.post('/get-latest-script', async (req, res) => {
    const { key, hwid } = req.body || {};
    if (!key || !hwid) return res.status(400).json({ status: "error", message: "Missing Data" });

    try {
        let verifyData;
        if (!isExternalPanelConfigured(req)) {
            const result = verifyLocalKey(key, hwid);
            verifyData = result.body;
        } else {
            const verifyRes = await fetchWithRetry(`${RAW_MAIN_PANEL_URL}/verify`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ key, hwid })
            });
            verifyData = await safeParseJson(verifyRes);
        }

        if (verifyData.status !== "success") {
            return res.status(403).json({ status: "error", message: verifyData.message || "Invalid Key" });
        }

        const scriptPath = path.join(__dirname, 'latest_script.lua');
        if (!fs.existsSync(scriptPath)) {
            return res.status(500).json({ status: "error", message: "Script file not found on server." });
        }

        const scriptContent = fs.readFileSync(scriptPath, 'utf8');
        const base64Script = Buffer.from(scriptContent, 'utf8').toString('base64');

        return res.json({ status: "success", script: base64Script });
    } catch (err) {
        console.error("Get Script Error:", err);
        res.status(500).json({ status: "error", message: "Server Error" });
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => console.log(`🚀 Reseller Server running on port ${PORT}`));
