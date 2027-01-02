package com.huskydg.magicv2ray;

import java.util.Base64;

/** Host test of {@link NodeEndpoint}, run by app/src/test/run_endpoint_test.sh. */
public final class NodeEndpointTest {
    private static int failures;

    private static void check(String link, String want) {
        NodeEndpoint e = NodeEndpoint.parse(link);
        String got = e == null ? "null" : e.host + " " + e.port + (e.tcp ? " tcp" : " udp");
        if (!got.equals(want)) {
            failures++;
            System.out.println("FAIL " + link + ": " + got + ", want " + want);
        }
    }

    private static String b64(String s) {
        return Base64.getEncoder().withoutPadding().encodeToString(s.getBytes());
    }

    public static void main(String[] args) {
        check("vless://uuid@a.example.com:443?security=reality&type=tcp#My node", "a.example.com 443 tcp");
        check("vless://uuid@[2001:db8::1]:8443/?type=ws", "2001:db8::1 8443 tcp");
        check("vless://uuid@a.example.com:443?type=kcp", "a.example.com 443 udp");
        check("trojan://p@ss/word@b.example.com:443", "b.example.com 443 tcp");
        check("ss://" + b64("aes-256-gcm:pw") + "@1.2.3.4:8388#x", "1.2.3.4 8388 tcp");
        check("ss://" + b64("aes-256-gcm:pw@1.2.3.4:8388") + "#x", "1.2.3.4 8388 tcp");
        check("vmess://" + b64("{\"add\":\"c.example.com\",\"port\":\"80\",\"net\":\"ws\"}"), "c.example.com 80 tcp");
        check("vmess://" + b64("{\"add\":\"c.example.com\",\"port\":443,\"net\":\"quic\"}"), "c.example.com 443 udp");
        check("socks://127.0.0.1:1080", "127.0.0.1 1080 tcp");
        check("vless://uuid@a.example.com", "a.example.com -1 tcp");
        check("hysteria2://pw@d.example.com:443", "null");
        check("chain://localhost/?hopList=%5B%5D", "null");
        check("freedom://localhost", "null");
        check("vmess://not*base64", "null");
        check("garbage", "null");
        if (failures > 0) System.exit(1);
        System.out.println("NodeEndpoint OK");
    }
}
