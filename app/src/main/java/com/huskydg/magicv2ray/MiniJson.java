package com.huskydg.magicv2ray;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Tiny strict JSON reader / writer with no Android dependency, so the remote WebUI server runs the same
 * in the app process and in the bare app_process root daemon (and in host unit tests).
 * Objects are {@code Map<String,Object>}, arrays {@code List<Object>}, numbers {@code Double} / {@code Long},
 * plus {@code String}, {@code Boolean} and {@code null}. Nesting is limited to 32 levels.
 */
final class MiniJson {
    private final String s;
    private int p;

    private MiniJson(String s) {
        this.s = s;
    }

    static final class ParseException extends Exception {
        ParseException(String m) {
            super(m);
        }
    }

    static Object parse(String text) throws ParseException {
        if (text == null) throw new ParseException("null input");
        MiniJson j = new MiniJson(text);
        j.ws();
        Object v = j.value(0);
        j.ws();
        if (j.p != j.s.length()) throw new ParseException("trailing data at " + j.p);
        return v;
    }

    @SuppressWarnings("unchecked")
    static Map<String, Object> parseObject(String text) throws ParseException {
        Object o = parse(text);
        if (!(o instanceof Map)) throw new ParseException("JSON object expected");
        return (Map<String, Object>) o;
    }

    private void ws() {
        while (p < s.length()) {
            char c = s.charAt(p);
            if (c == ' ' || c == '\t' || c == '\n' || c == '\r') p++;
            else break;
        }
    }

    private Object value(int depth) throws ParseException {
        if (depth > 32) throw new ParseException("too deep");
        if (p >= s.length()) throw new ParseException("unexpected end");
        char c = s.charAt(p);
        switch (c) {
            case '{': return object(depth);
            case '[': return array(depth);
            case '"': return string();
            case 't': lit("true"); return Boolean.TRUE;
            case 'f': lit("false"); return Boolean.FALSE;
            case 'n': lit("null"); return null;
            default: return number();
        }
    }

    private void lit(String w) throws ParseException {
        if (!s.startsWith(w, p)) throw new ParseException("bad literal at " + p);
        p += w.length();
    }

    private Map<String, Object> object(int depth) throws ParseException {
        Map<String, Object> m = new LinkedHashMap<>();
        p++;
        ws();
        if (p < s.length() && s.charAt(p) == '}') { p++; return m; }
        for (;;) {
            ws();
            if (p >= s.length() || s.charAt(p) != '"') throw new ParseException("key expected at " + p);
            String k = string();
            ws();
            if (p >= s.length() || s.charAt(p) != ':') throw new ParseException("':' expected at " + p);
            p++;
            ws();
            m.put(k, value(depth + 1));
            ws();
            if (p >= s.length()) throw new ParseException("unexpected end");
            char c = s.charAt(p++);
            if (c == '}') return m;
            if (c != ',') throw new ParseException("',' expected at " + (p - 1));
        }
    }

    private List<Object> array(int depth) throws ParseException {
        List<Object> l = new ArrayList<>();
        p++;
        ws();
        if (p < s.length() && s.charAt(p) == ']') { p++; return l; }
        for (;;) {
            ws();
            l.add(value(depth + 1));
            ws();
            if (p >= s.length()) throw new ParseException("unexpected end");
            char c = s.charAt(p++);
            if (c == ']') return l;
            if (c != ',') throw new ParseException("',' expected at " + (p - 1));
        }
    }

    private String string() throws ParseException {
        StringBuilder b = new StringBuilder();
        p++;
        while (p < s.length()) {
            char c = s.charAt(p++);
            if (c == '"') return b.toString();
            if (c < 0x20) throw new ParseException("control character in string");
            if (c != '\\') { b.append(c); continue; }
            if (p >= s.length()) break;
            char e = s.charAt(p++);
            switch (e) {
                case '"': b.append('"'); break;
                case '\\': b.append('\\'); break;
                case '/': b.append('/'); break;
                case 'b': b.append('\b'); break;
                case 'f': b.append('\f'); break;
                case 'n': b.append('\n'); break;
                case 'r': b.append('\r'); break;
                case 't': b.append('\t'); break;
                case 'u':
                    if (p + 4 > s.length()) throw new ParseException("bad \\u escape");
                    try {
                        b.append((char) Integer.parseInt(s.substring(p, p + 4), 16));
                    } catch (NumberFormatException x) {
                        throw new ParseException("bad \\u escape");
                    }
                    p += 4;
                    break;
                default: throw new ParseException("bad escape");
            }
        }
        throw new ParseException("unterminated string");
    }

    private Object number() throws ParseException {
        int st = p;
        if (p < s.length() && s.charAt(p) == '-') p++;
        while (p < s.length() && "0123456789.eE+-".indexOf(s.charAt(p)) >= 0) p++;
        String t = s.substring(st, p);
        if (t.isEmpty() || t.equals("-")) throw new ParseException("unexpected character at " + st);
        try {
            if (t.indexOf('.') < 0 && t.indexOf('e') < 0 && t.indexOf('E') < 0) return Long.parseLong(t);
            return Double.parseDouble(t);
        } catch (NumberFormatException e) {
            throw new ParseException("bad number at " + st);
        }
    }

    // ------------------------------------------------------------------ writer

    @SuppressWarnings("unchecked")
    static String write(Object v) {
        StringBuilder b = new StringBuilder();
        write(b, v);
        return b.toString();
    }

    @SuppressWarnings("unchecked")
    private static void write(StringBuilder b, Object v) {
        if (v == null) b.append("null");
        else if (v instanceof String) quote(b, (String) v);
        else if (v instanceof Boolean || v instanceof Integer || v instanceof Long) b.append(v);
        else if (v instanceof Number) {
            double d = ((Number) v).doubleValue();
            b.append(Double.isNaN(d) || Double.isInfinite(d) ? "null" : v.toString());
        } else if (v instanceof Map) {
            b.append('{');
            boolean first = true;
            for (Map.Entry<String, Object> e : ((Map<String, Object>) v).entrySet()) {
                if (!first) b.append(',');
                first = false;
                quote(b, e.getKey());
                b.append(':');
                write(b, e.getValue());
            }
            b.append('}');
        } else if (v instanceof List) {
            b.append('[');
            boolean first = true;
            for (Object o : (List<Object>) v) {
                if (!first) b.append(',');
                first = false;
                write(b, o);
            }
            b.append(']');
        } else quote(b, v.toString());
    }

    static void quote(StringBuilder b, String s) {
        b.append('"');
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"': b.append("\\\""); break;
                case '\\': b.append("\\\\"); break;
                case '\n': b.append("\\n"); break;
                case '\r': b.append("\\r"); break;
                case '\t': b.append("\\t"); break;
                case '\b': b.append("\\b"); break;
                case '\f': b.append("\\f"); break;
                case '<': b.append("\\u003c"); break;      // never close a <script> by accident
                default:
                    if (c < 0x20 || c == 0x2028 || c == 0x2029) b.append(String.format("\\u%04x", (int) c));
                    else b.append(c);
            }
        }
        b.append('"');
    }

    /** {@code {"k1":v1,"k2":v2,...}} from alternating keys and values. */
    static Map<String, Object> obj(Object... kv) {
        Map<String, Object> m = new LinkedHashMap<>();
        for (int i = 0; i + 1 < kv.length; i += 2) m.put((String) kv[i], kv[i + 1]);
        return m;
    }
}
