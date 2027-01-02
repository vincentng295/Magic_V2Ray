#!/bin/sh
# Host test of the node link parser of the external API. Needs a JDK and an org.json jar (ORG_JSON=<path>).
set -e
cd "$(dirname "$0")/.."
J=main/java/com/huskydg/magicv2ray; OUT=$(mktemp -d); CP=${ORG_JSON:-/usr/share/java/json.jar}
${JAVAC:-javac} -cp "$CP" -d "$OUT" $J/NodeEndpoint.java test/java/com/huskydg/magicv2ray/NodeEndpointTest.java
java -cp "$OUT:$CP" com.huskydg.magicv2ray.NodeEndpointTest
