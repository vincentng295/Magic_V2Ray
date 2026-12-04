package com.huskydg.magicv2ray;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.net.Inet4Address;
import java.net.Inet6Address;
import java.net.InetAddress;
import java.util.Enumeration;
import java.util.HashSet;
import java.util.LinkedHashSet;

/**
 * What the device knows about its current network: the DNS servers of the underlying (non-VPN) network and
 * its own addresses. No WebView, no Activity: used by the WebUI bridge ({@link KsuBridge}), by the VpnService
 * ({@link MagicVpnService}) and by the root helper run through app_process ({@link DnsRefreshMain}), which
 * only has a system Context.
 */
final class NetInfo {

    private NetInfo() {
    }

    private static boolean isPhysical(ConnectivityManager cm, Network n) {
        NetworkCapabilities c = cm.getNetworkCapabilities(n);
        return c != null && !c.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
                && c.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
    }

    /**
     * DNS servers of the underlying (non-VPN) network, in the order Android uses them. Dropped here: the wildcard
     * address (0.0.0.0 / ::), loopback and IPv6 link-local servers (they need a scope id that a bare UDP query
     * to "fe80::1" cannot carry). Empty when nothing usable is known.
     */
    static JSONArray systemDnsServers(Context ctx) {
        JSONArray out = new JSONArray();
        try {
            ConnectivityManager cm = (ConnectivityManager) ctx.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return out;
            Network pick = null;
            Network act = cm.getActiveNetwork();
            if (act != null && isPhysical(cm, act)) pick = act;
            if (pick == null) {
                for (Network n : cm.getAllNetworks()) {
                    if (isPhysical(cm, n)) {
                        pick = n;
                        break;
                    }
                }
            }
            if (pick == null) return out;
            LinkProperties lp = cm.getLinkProperties(pick);
            if (lp == null) return out;
            LinkedHashSet<String> seen = new LinkedHashSet<>();
            for (InetAddress a : lp.getDnsServers()) {
                if (a == null || a.isAnyLocalAddress() || a.isLoopbackAddress()) continue;
                if (a instanceof Inet6Address && a.isLinkLocalAddress()) continue;
                String host = a.getHostAddress();
                if (host == null) continue;
                int pct = host.indexOf('%');
                if (pct >= 0) host = host.substring(0, pct);
                if (host.isEmpty() || "0.0.0.0".equals(host) || "::".equals(host)) continue;
                seen.add(host);
            }
            for (String h : seen) out.put(h);
        } catch (RuntimeException ignored) {
        }
        return out;
    }

    private static void addLocalAddr(JSONArray out, HashSet<String> seen, String iface, InetAddress a) {
        if (a == null || a.isLoopbackAddress() || a.isLinkLocalAddress() || a.isAnyLocalAddress()
                || a.isMulticastAddress()) return;
        String host = a.getHostAddress();
        int pct = host.indexOf('%');
        if (pct >= 0) host = host.substring(0, pct);
        if (!seen.add(host)) return;
        try {
            out.put(new JSONObject().put("iface", iface == null ? "" : iface).put("addr", host));
        } catch (JSONException e) { /* cannot happen for plain strings */ }
    }

    /**
     * Every usable local address as [{iface, addr}]: ConnectivityManager (Wi-Fi / mobile) merged with
     * NetworkInterface (also hotspot / USB-tether interfaces). Loopback, link-local, wildcard and VPN
     * addresses are dropped. Same list the "Expose SOCKS5 port to LAN" box shows.
     */
    static JSONArray localAddresses(Context ctx) {
        JSONArray out = new JSONArray();
        HashSet<String> seen = new HashSet<>();
        try {
            ConnectivityManager cm = (ConnectivityManager) ctx.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm != null) {
                for (Network n : cm.getAllNetworks()) {
                    NetworkCapabilities c = cm.getNetworkCapabilities(n);
                    if (c == null || c.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) continue;
                    LinkProperties lp = cm.getLinkProperties(n);
                    if (lp == null || lp.getInterfaceName() == null) continue;
                    for (LinkAddress la : lp.getLinkAddresses()) {
                        addLocalAddr(out, seen, lp.getInterfaceName(), la.getAddress());
                    }
                }
            }
        } catch (RuntimeException e) { /* fall through to NetworkInterface */ }
        try {
            Enumeration<java.net.NetworkInterface> ifs = java.net.NetworkInterface.getNetworkInterfaces();
            while (ifs != null && ifs.hasMoreElements()) {
                java.net.NetworkInterface ni = ifs.nextElement();
                try {
                    if (!ni.isUp()) continue;
                } catch (java.net.SocketException e) {
                    continue;
                }
                Enumeration<InetAddress> as = ni.getInetAddresses();
                while (as.hasMoreElements()) addLocalAddr(out, seen, ni.getName(), as.nextElement());
            }
        } catch (java.net.SocketException | RuntimeException e) { /* keep what we have */ }
        return out;
    }

    /** Same interface filter as LOCAL_ADDR_SKIP_IFACE_RE in main.js: loopback and Xray's own tun. */
    static boolean skipIface(String iface) {
        return iface != null && iface.matches("(?i)^(lo|xraytun\\d*|tun\\d*)$");
    }

    /** The addresses {@code gateway.local} stands for (what injectGatewayLocalHosts() in main.js pins). */
    static JSONArray gatewayAddresses(Context ctx) {
        JSONArray all = localAddresses(ctx), out = new JSONArray();
        for (int i = 0; i < all.length(); i++) {
            JSONObject o = all.optJSONObject(i);
            if (o == null || skipIface(o.optString("iface"))) continue;
            String a = o.optString("addr");
            if (!a.isEmpty()) out.put(a);
        }
        return out;
    }

    /** Short fingerprint of "which network are we on": changes when DNS servers or the device's addresses do. */
    static String signature(Context ctx) {
        return systemDnsServers(ctx).toString() + "|" + gatewayAddresses(ctx).toString();
    }

    static boolean isV4(InetAddress a) {
        return a instanceof Inet4Address;
    }
}
