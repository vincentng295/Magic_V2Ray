package com.huskydg.magicv2ray;

import org.json.JSONException;
import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.Locale;

/** The server a node link dials, for {@link ExternalTest}. Plain Java, so it runs in a host test. */
final class NodeEndpoint {
    static final int MAX_LINK = 8192;

    /** Without brackets; "" when the link names none. */
    final String host;
    /** -1 when the link names none. */
    final int port;
    /** False when the node runs over UDP, so there is no TCP port to time. */
    final boolean tcp;

    private NodeEndpoint(String host, int port, boolean tcp) {
        this.host = host;
        this.port = port;
        this.tcp = tcp;
    }

    /** Null for a link with no single server (chain, group, freedom, UDP protocols) or one that can not be read. */
    static NodeEndpoint parse(String link) {
        if (link == null || link.length() > MAX_LINK) return null;
        String s = link.trim();
        int i = s.indexOf("://");
        if (i <= 0) return null;
        String scheme = s.substring(0, i).toLowerCase(Locale.ROOT);
        if (!scheme.matches("vless|vmess|trojan|ss|shadowsocks|socks|socks5|http|https")) return null;
        String rest = s.substring(i + 3);
        int hash = rest.indexOf('#');
        if (hash >= 0) rest = rest.substring(0, hash);
        int q = rest.indexOf('?');
        String query = q < 0 ? "" : rest.substring(q + 1);
        String main = q < 0 ? rest : rest.substring(0, q);
        try {
            if (main.indexOf('@') < 0 && scheme.equals("vmess")) {           // base64(JSON)
                JSONObject j = new JSONObject(decode(main));
                return new NodeEndpoint(unbracket(j.optString("add").trim()), number(j.optString("port")),
                        isTcp(j.optString("net"), j.optString("alpn")));
            }
            if (main.indexOf('@') < 0 && (scheme.equals("ss") || scheme.equals("shadowsocks"))) {
                main = decode(main.replaceAll("/+$", ""));                    // base64(method:password@host:port)
            }
            String hostPort = main.substring(main.lastIndexOf('@') + 1);     // the password may hold '/' or '@'
            int slash = hostPort.indexOf('/');
            if (slash >= 0) hostPort = hostPort.substring(0, slash);
            int colon = hostPort.lastIndexOf(':');
            if (colon < hostPort.lastIndexOf(']')) colon = -1;                // a colon inside [v6]
            String host = unbracket(colon < 0 ? hostPort : hostPort.substring(0, colon));
            int port = colon < 0 ? -1 : number(hostPort.substring(colon + 1));
            return new NodeEndpoint(host, port, isTcp(param(query, "type"), param(query, "alpn")));
        } catch (JSONException | IllegalArgumentException e) {
            return null;
        }
    }

    private static boolean isTcp(String network, String alpn) {
        return !network.matches("kcp|mkcp|quic|hysteria") && !alpn.startsWith("h3");
    }

    private static String param(String query, String name) {
        for (String p : query.split("&")) if (p.startsWith(name + "=")) return p.substring(name.length() + 1);
        return "";
    }

    private static String unbracket(String h) {
        return h.startsWith("[") && h.endsWith("]") ? h.substring(1, h.length() - 1) : h;
    }

    private static int number(String s) {
        try {
            int n = Integer.parseInt(s.trim());
            return n >= 1 && n <= 65535 ? n : -1;
        } catch (NumberFormatException e) {
            return -1;
        }
    }

    /** Standard or URL-safe base64, padded or not. */
    private static String decode(String s) {
        String b = s.replace('-', '+').replace('_', '/').replaceAll("[\\s=]", "");
        return new String(Base64.getDecoder().decode(b), StandardCharsets.UTF_8);
    }
}
