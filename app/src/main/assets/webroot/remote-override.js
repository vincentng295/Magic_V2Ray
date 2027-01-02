// Loaded after main.js, only on the remote WebUI. main.js writes its data files with writeFileB64(), which builds
// a shell command around the content. Remotely there is no shell: the same function becomes one typed PUT of the
// content to a fixed, named data file (see RemoteApi.FILES). Any other path is refused.
// It also takes over the node probes (Check HTTP / Check IP), which used to be a root shell script (see the end of the file).
(function () {
    'use strict';
    if (!window.MV_REMOTE) return;

    // Desktop backend (Linux / Windows): hide what only the Android engines implement. A style sheet works
    // whenever main.js builds or greys these rows.
    if (window.MV_REMOTE.info.platform === 'pc') {
        var hidden = ['set-networkmode', 'set-enableipv6ula', 'set-bypassvpn', 'set-bypassiface', 'set-bypassiface-list'];
        if (window.MV_REMOTE.info.os !== 'linux') hidden.push('set-allowtether');
        var rows = hidden.map(function (id) { return '.setting-item-row:has(#' + id + ')'; });
        var boxes = ['#lan-bypass-list', '#btn-export-logs'].map(function (s) { return '.settings-group-box:has(' + s + ')'; });
        var style = document.createElement('style');
        style.textContent = rows.concat(boxes, ['#bypassiface-sub-fields', '#enableipv6ula-sub-fields', '#shizuku-share-box', '#socks-loopback-box',
            '#nonroot-notice', '#btn-log-export', '.root-only-note', '[data-tab="tab-access"]']).join(',') + '{display:none !important}';
        document.head.appendChild(style);
    }
    // "Export app logs" is a browser download here and has no app.log: say so
    var desc = document.querySelector('[data-i18n="desc_export_logs"]');
    if (desc) {
        desc.setAttribute('data-i18n', 'desc_export_logs_remote');
        if (typeof t === 'function') desc.textContent = t('desc_export_logs_remote');
    }

    window.writeFileB64 = function (path, content, callback) {
        var cb = callback || function () { };
        var key = window.MV_REMOTE.fileKey(String(path));
        if (!key) { cb('', 'not allowed', 1); return; }
        window.MV_REMOTE.xhr('PUT', '/api/files/' + key, { content: String(content) }, true, function (r) {
            if (r.ok) cb('', '', 0); else cb('', r.error || 'write failed', 1);
        });
    };

    // ---- Check HTTP / Check IP: the page used to start a throw-away xray from a root shell script. Here the server does it
    // (POST /api/probe/*, root mode) and the HTTP request of a Check IP goes through that probe's SOCKS inbound as before.
    var X = window.MV_REMOTE.xhr;
    function post(path, body) { return new Promise(function (resolve) { X('POST', path, body, true, resolve); }); }

    // Outbound-domain DNS pinning (Check HTTP / Check IP and the config itself): the page asks the device's `dnsjson`
    // and system DNS list, neither exists in a browser. The device resolves instead (POST /api/resolve, through the
    // DNS servers of the real network); the one placeholder "server" only keeps the page's own checks from giving up.
    window._getSystemDnsServers = function () { return ['device']; };
    window._resolveDomainViaServers = async function (domain) {
        if (_isReservedLocalName(domain)) return [];
        var r = await post('/api/resolve', { host: String(domain) });
        return r && r.ok && Array.isArray(r.ips) ? r.ips.filter(function (x) { return typeof x === 'string' && x; }) : [];
    };

    // Check HTTP / Check IP only (a real start is untouched): the device resolves the node's server names, as for
    // TCPing, and they are pinned in the probe's dns.hosts. No shared deadline, and no DoH server names to wait for.
    window._pinProbeDns = async function (configStr) {
        var cfg = JSON.parse(configStr);
        var dns = cfg.dns && typeof cfg.dns === 'object' ? cfg.dns : (cfg.dns = {});
        var hosts = dns.hosts && typeof dns.hosts === 'object' ? dns.hosts : (dns.hosts = {});
        await Promise.all(_collectOutboundDomains(cfg).map(async function (d) {
            if (Object.prototype.hasOwnProperty.call(hosts, d)) return;   // user / built-in entry wins
            var ips = await window._resolveDomainViaServers(d);
            if (ips.length) hosts[d] = ips;
        }));
        return JSON.stringify(cfg);
    };

    window._startProbeXray = async function (tmpFile, configB64) {
        var m = /\/(\d+)\.json$/.exec(String(tmpFile));
        if (!m) return '';
        var r = await post('/api/probe/start', { slot: +m[1], config: configB64 });
        return r && r.ok && r.handle ? r.handle : '';
    };
    window._stopProbeXray = async function (handle) {
        if (handle) await post('/api/probe/stop', { handle: String(handle) });
    };
    window._runObsProbe = async function (baseCfgStr, probeUrl) {
        var slot = await _acquireTestSlot();
        try {
            var built;
            try { built = _buildXrayTestInbound(baseCfgStr, slot, 'obs', probeUrl); } catch (e) { return -1; }
            var finalConfig = await _pinProbeDns(built.configStr);
            var r = await post('/api/probe/obs', { slot: slot, config: utoa(finalConfig), waitMs: OBS_WAIT_MS });
            var out = r && r.ok ? String(r.out || '') : '';
            // "<tag>\t<alive 0|1>\t<delay ms>" lines from the observatory
            var row = out.split('\n').map(function (l) { return l.trim().split('\t'); }).find(function (f) { return f[0] === OBS_SUBJECT; });
            var ms = row ? parseInt(row[2], 10) : NaN;
            return (row && row[1] === '1' && !isNaN(ms) && ms >= 0) ? Math.max(ms, 1) : -1;
        } finally {
            _releaseTestSlot(slot);
        }
    };
})();
