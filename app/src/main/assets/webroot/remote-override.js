// Loaded after main.js, only on the remote WebUI. main.js writes its data files with writeFileB64(), which builds
// a shell command around the content. Remotely there is no shell: the same function becomes one typed PUT of the
// content to a fixed, named data file (see RemoteApi.FILES). Any other path is refused.
(function () {
    'use strict';
    if (!window.MV_REMOTE) return;
    window.writeFileB64 = function (path, content, callback) {
        var cb = callback || function () { };
        var key = window.MV_REMOTE.fileKey(String(path));
        if (!key) { cb('', 'not allowed', 1); return; }
        window.MV_REMOTE.xhr('PUT', '/api/files/' + key, { content: String(content) }, true, function (r) {
            if (r.ok) cb('', '', 0); else cb('', r.error || 'write failed', 1);
        });
    };
})();
